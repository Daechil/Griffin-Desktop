import { Constants } from 'youtubei.js/web';
import { SabrStream } from 'googlevideo/sabr-stream';
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import { readResponseBytesWithMeta } from '@/playback/manifestFile';
import { botguard } from '@/playback/youtube/botguard';
import { getInnertube, getSignedInnertube, renewAnonymousSession } from '@/playback/youtube/innertube';
import { CLIENT_ORDER, resolvePlayer, UnplayableError, usesWebPo, type PlayerClientName, type ResolvedPlayer } from '@/playback/youtube/resolver';

/**
 * A picture wider than this is a music video; a square one is YouTube's art
 * track for a song (the player's own rule, YouTubeEngine.MIN_VIDEO_ASPECT).
 */
const MIN_VIDEO_ASPECT = 1.2;

/** The track's audio, and whether YouTube serves it as a music video rather than a song. */
export interface TrackAudio {
  bytes: ArrayBuffer;
  musicVideo: boolean;
  /** "audio/webm; codecs=\"opus\"", for naming a saved copy. */
  mime: string;
  /** True when the audio stream hit its byte cap before reaching EOF (must not be analysed as a full track). */
  truncated?: boolean;
  /** GRIFFIN: a downloaded copy may be another master than YouTube's; nothing made of one passes for the other. */
  origin: 'youtube' | 'local';
}

export interface FetchAudioOptions {
  /** Stops reading past this many bytes (analysis needs 40 MB at most; a download wants it all). */
  maxBytes?: number;
  /** Bytes read so far, and the file's size when YouTube states it. */
  onProgress?: (read: number, total: number) => void;
  /** Ask as the signed-in user first, for YouTube Premium's ~256 kbps Opus (downloads, and analysis while YouTube Premium audio is on). */
  premium?: boolean;
  /** Prefer AAC in MP4 (`.m4a`) over WebM/Opus (used by audio downloads). */
  preferM4a?: boolean;
  /** Target upper bitrate ceiling in bps (used by Standard quality downloads). */
  maxBitrate?: number;
  /** Read from a locally downloaded copy when available (used by Automix analysis; disabled by downloads). */
  allowLocal?: boolean;
}

/** googlevideo serves a direct URL in ranges; Android (vivi/InnerTubeX) asks for 512 KiB–1 MiB at a time. */
const CHUNK_BYTES = 1024 * 1024;
const MAX_BYTES = 40 * 1024 * 1024;
// GRIFFIN: upstream BitChord-PC 356b02df (160 MB streaming cap for lossless/local Automix audio)
export const MAX_AUTOMIX_AUDIO_BYTES = 160 * 1024 * 1024;
const MAX_REFUSALS = 2;

function totalFromContentRange(header: string | null): number {
  if (!header) return 0;
  const match = /\/(\d+)$/.exec(header.trim());
  return match ? Number(match[1]) || 0 : 0;
}

function concatParts(parts: Uint8Array[], totalBytes: number): ArrayBuffer {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}

function isMusicVideo(info: ResolvedPlayer['info']): boolean {
  const pictures = (info.streaming_data?.adaptive_formats ?? []).filter((f) => f.has_video && f.width && f.height);
  const widest = pictures.sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
  return !!widest && widest.width! / widest.height! >= MIN_VIDEO_ASPECT;
}

function chooseFormatByBitrate<T>(items: T[], getBitrate: (item: T) => number, maxBitrate?: number): T | undefined {
  if (!items.length) return undefined;
  const descending = [...items].sort((a, b) => getBitrate(b) - getBitrate(a));
  if (!maxBitrate || !Number.isFinite(maxBitrate)) return descending[0];
  const capped = descending.filter((item) => getBitrate(item) <= maxBitrate);
  return capped[0] ?? descending[descending.length - 1];
}

function pickDirectFormat(
  info: ResolvedPlayer['info'],
  itag: number | undefined,
  preferM4a: boolean,
  maxBitrate?: number,
) {
  const audio = (info.streaming_data?.adaptive_formats ?? []).filter(
    (f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher) && !f.is_drc,
  );
  const pick = (mime: string) =>
    chooseFormatByBitrate(
      audio.filter((f) => f.mime_type.startsWith(mime)),
      (f) => f.bitrate,
      maxBitrate,
    );
  return (
    (itag !== undefined ? audio.find((f) => f.itag === itag) : undefined) ??
    (preferM4a ? pick('audio/mp4') ?? pick('audio/webm') : pick('audio/webm') ?? pick('audio/mp4'))
  );
}

/**
 * Resolves a direct downloadable audio URL (skipping clients like YTMUSIC/WEB
 * that answer with SABR-only so VISIONOS can be tried), and keeps any SABR
 * player response as a fallback when no client gives direct URLs.
 */
async function resolveDirectOrSabr(
  videoId: string,
  itag?: number,
  premium = false,
  preferM4a = false,
  maxBitrate?: number,
  /** GRIFFIN: clients already refused this track's audio, as [refusalKey]s. */
  refused: ReadonlySet<string> = new Set(),
): Promise<
  | { kind: 'direct'; resolved: ResolvedPlayer; url: URL; total: number; itag: number; musicVideo: boolean; mime: string }
  | { kind: 'sabr'; resolved: ResolvedPlayer }
> {
  let sabrFallback: ResolvedPlayer | null = null;
  const attempts: { signed: boolean; skip: Set<PlayerClientName> }[] =
    premium && ytAuthSnapshot().signedIn
      ? [
          { signed: true, skip: new Set() },
          { signed: false, skip: new Set() },
        ]
      : [{ signed: false, skip: new Set() }];

  for (const attempt of attempts) {
    for (const client of CLIENT_ORDER) if (refused.has(refusalKey(client, attempt.signed))) attempt.skip.add(client);
    for (let walk = 0; walk < 4; walk++) {
      let resolved: ResolvedPlayer;
      try {
        const yt = attempt.signed ? await getSignedInnertube() : await getInnertube();
        resolved = await resolvePlayer(yt, videoId, attempt.skip, attempt.signed);
      } catch (error) {
        // GRIFFIN: as the player does: with YouTube Premium audio off, only an age gate with nothing
        // anonymous to play is a reason to ask signed in.
        if (error instanceof UnplayableError && error.ageGated && !premium && !attempt.signed && !sabrFallback && ytAuthSnapshot().signedIn) {
          attempts.push({ signed: true, skip: new Set() });
        }
        break;
      }

      const format = pickDirectFormat(resolved.info, itag, preferM4a, maxBitrate);
      if (format) {
        const url = new URL(await format.decipher(resolved.yt.session.player));
        if (usesWebPo(resolved.client)) {
          const pot = await botguard.mint(videoId);
          if (pot) url.searchParams.set('pot', pot);
        }
        return {
          kind: 'direct',
          resolved,
          url,
          total: Number(format.content_length) || 0,
          itag: format.itag,
          musicVideo: isMusicVideo(resolved.info),
          mime: format.mime_type,
        };
      }

      if (!sabrFallback && resolved.info.streaming_data?.server_abr_streaming_url) {
        sabrFallback = resolved;
      }
      if (itag !== undefined) break;
      attempt.skip.add(resolved.client);
    }
  }

  if (sabrFallback) return { kind: 'sabr', resolved: sabrFallback };
  throw new Error('no downloadable YouTube audio found');
}

const refusalKey = (client: PlayerClientName, signed: boolean) => `${client}:${signed}`;

async function fetchSabrAudio(
  resolved: ResolvedPlayer,
  signal: AbortSignal | undefined,
  maxBytes: number,
  onProgress: ((read: number, total: number) => void) | undefined,
  preferM4a: boolean,
  maxBitrate?: number,
): Promise<TrackAudio> {
  const { videoId, info, yt } = resolved;
  const streaming = info.streaming_data!;
  const sessionClient = yt.session.context.client;
  const poToken = usesWebPo(resolved.client) ? await botguard.mint(videoId) : undefined;
  const sabrFormats = streaming.adaptive_formats
    .filter((f) => !f.is_drc)
    .map(buildSabrFormat);
  const durationMs = Number(info.basic_info.duration ?? 0) * 1000;

  const sabr = new SabrStream({
    formats: sabrFormats,
    serverAbrStreamingUrl: await yt.session.player!.decipher(streaming.server_abr_streaming_url!),
    videoPlaybackUstreamerConfig:
      info.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config,
    poToken,
    durationMs,
    clientInfo: {
      osName: sessionClient.osName,
      osVersion: sessionClient.osVersion,
      clientName: parseInt(Constants.CLIENT_NAME_IDS[sessionClient.clientName as keyof typeof Constants.CLIENT_NAME_IDS]),
      clientVersion: sessionClient.clientVersion,
    },
    fetch: (input, init) => fetch(input, { ...init, ...(signal ? { signal } : {}) }),
  });

  const onAbort = () => sabr.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const { audioStream, selectedFormats } = await sabr.start({
      audioFormat: (formats) => {
        const mime = preferM4a ? 'audio/mp4' : 'audio/webm';
        return (
          chooseFormatByBitrate(
            formats.filter((f) => f.mimeType?.includes(mime)),
            (f) => f.bitrate ?? 0,
            maxBitrate,
          ) ?? formats[0]
        );
      },
      preferOpus: !preferM4a,
      preferMP4: preferM4a,
      enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
    });

    const expectedTotal = Number(selectedFormats.audioFormat.contentLength ?? 0) || 0;
    const reader = audioStream.getReader();
    const parts: Uint8Array[] = [];
    let read = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        if (Number.isFinite(maxBytes) && read + value.byteLength > maxBytes) {
          const keep = Math.max(0, Math.trunc(maxBytes) - read);
          if (keep > 0) {
            parts.push(value.subarray(0, keep));
            read += keep;
          }
          truncated = true;
          onProgress?.(read, expectedTotal);
          sabr.abort();
          break;
        }
        parts.push(value);
        read += value.byteLength;
        onProgress?.(read, expectedTotal);
      }
    }
    return {
      bytes: concatParts(parts, read),
      musicVideo: isMusicVideo(info),
      mime: selectedFormats.audioFormat.mimeType ?? (preferM4a ? 'audio/mp4' : 'audio/webm'),
      truncated,
      origin: 'youtube',
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * The whole audio file of [videoId], for analysis and downloads: walks YouTube
 * clients for a direct audio URL first (VISIONOS serves direct ranges without
 * SABR), and falls back to `SabrStream` when only SABR is offered.
 */
export async function fetchTrackAudio(
  videoId: string,
  signal?: AbortSignal,
  options: FetchAudioOptions = {},
): Promise<TrackAudio> {
  const {
    maxBytes = MAX_BYTES,
    onProgress,
    premium = false,
    preferM4a = false,
    maxBitrate,
    allowLocal = true,
  } = options;
  if (allowLocal) {
    const { resolveLocalDownload } = await import('@/playback/downloadedStore');
    const local = await resolveLocalDownload(videoId).catch(() => null);
    if (local) {
      const res = await fetch(local.url, { signal, credentials: 'omit' });
      if (res.ok) {
        // GRIFFIN: upstream BitChord-PC 356b02df + P2-2 — enforce the 160 MB Automix audio cap while streaming and report truncation.
        const localLimit = options.maxBytes ?? MAX_AUTOMIX_AUDIO_BYTES;
        const { bytes: capped, truncated } = await readResponseBytesWithMeta(res, localLimit, true);
        const bytes = concatParts([capped], capped.byteLength);
        onProgress?.(bytes.byteLength, bytes.byteLength);
        return {
          bytes,
          musicVideo: false,
          mime: res.headers.get('content-type') || (local.ext === 'flac' ? 'audio/flac' : 'audio/mp4'),
          truncated,
          origin: 'local',
        };
      }
    }
  }
  const resolved = await resolveDirectOrSabr(videoId, undefined, premium, preferM4a, maxBitrate);
  if (resolved.kind === 'sabr') {
    return fetchSabrAudio(resolved.resolved, signal, maxBytes, onProgress, preferM4a, maxBitrate);
  }

  let source = resolved;
  const parts: Uint8Array[] = [];
  let at = 0;
  let total = source.total;
  let refusals = 0;
  const refused = new Set<string>();
  let truncated = false;

  for (;;) {
    const { url } = source;
    const end = total ? Math.min(total, at + CHUNK_BYTES) - 1 : at + CHUNK_BYTES - 1;
    url.searchParams.set('range', `${at}-${end}`);
    const response = await fetch(url, { signal, credentials: 'omit' });
    if (response.status === 403 && refusals < MAX_REFUSALS) {
      refusals++;
      // GRIFFIN: asking the same client on the same session again only gets the same 403: a refused anonymous
      // session is replaced, and failing that the next client is asked (in any format while nothing is read).
      const { client, signed, yt } = source.resolved;
      if (signed || !(await renewAnonymousSession(yt))) refused.add(refusalKey(client, signed));
      signal?.throwIfAborted();
      const retried = await resolveDirectOrSabr(videoId, at ? source.itag : undefined, premium, preferM4a, maxBitrate, refused);
      if (retried.kind !== 'direct') {
        if (at === 0) return fetchSabrAudio(retried.resolved, signal, maxBytes, onProgress, preferM4a, maxBitrate);
        throw new Error('the format changed to SABR mid-download');
      }
      source = retried;
      if (!total || !at) total = source.total;
      continue;
    }
    if (!response.ok) throw new Error(`audio fetch HTTP ${response.status} at byte ${at}`);
    if (!total) total = totalFromContentRange(response.headers.get('content-range'));
    const remaining = Number.isFinite(maxBytes) ? Math.max(0, Math.trunc(maxBytes) - at) : Infinity;
    const { bytes: part, truncated: partTruncated } = await readResponseBytesWithMeta(response, remaining, true);
    parts.push(part);
    at += part.byteLength;
    onProgress?.(at, total);
    const reachedEof = part.byteLength === 0 || (total ? at >= total : !partTruncated && part.byteLength < CHUNK_BYTES);
    if (partTruncated || (!reachedEof && at >= maxBytes)) {
      truncated = true;
      break;
    }
    if (reachedEof) break;
  }

  return { bytes: concatParts(parts, at), musicVideo: source.musicVideo, mime: source.mime, truncated, origin: 'youtube' };
}
