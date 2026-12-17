import {
  canCompareQualityWith,
  compareConfidence,
  eligibleRows,
  hasFilingLatin,
  isUnnamed,
  normalize,
  preferredRows,
  queries,
  rankedForSource,
  sharesArtist,
  withinSeconds,
  type MatchCandidate,
  type MatchTarget,
  type ScoredMatch,
} from '@/data/match/trackMatcher';
// GRIFFIN: multilingual OriginalNames fallback (Tier 1 YT hl=en, Tier 2 Apple Music US ±3s, offline Tier 3)
import { FALLBACK_LENGTH_SEC, forCrossCatalogue } from '@/griffin/originalNames';
// GRIFFIN: built-in Tidal & Qobuz lossless resolver & store
import {
  clearLosslessLookups,
  isLosslessKey,
  losslessConfigId,
  matchAndStreamLossless,
  searchBuiltInLossless,
  streamLosslessForKey,
  warmLosslessSearch,
} from '@/griffin/lossless/losslessResolve';
import { activeLosslessProviders, ensureLosslessLoaded } from '@/griffin/lossless/losslessStore';
import { trackLog } from '@/playback/trackLog';
import { AddonNotFound } from './client';
import { formatOf, isBetter, isLossless, qualityTier, statesNothingLossy, summary, unplayable, type StreamFormat } from './format';
import type { AddonStream, AddonTrack } from './models';
import { activeAddons, addonById, addonName, clientFor, ensureAddonsLoaded, lengthSlackSec, recordPolicy, useAddons, type AddonConfig } from './store';
import { selectBestAvailable } from './upgrade';

/**
 * From a queued track to an addon's copy of it (SourceResolver.kt). The
 * desktop app plays it the way the phone's "Direct Source Stream" does: the
 * addons are asked first, and YouTube plays only when none has the recording.
 * With no audition after the first note, the phone's bar for a substitute
 * applies up front: same runtime within a few seconds, a shared artist, and
 * the stream's own length checked once it's loaded (engine.ts).
 */

/** An addon stream, ready for the player. */
export interface ResolvedAddonStream {
  url: string;
  transport: 'hls' | 'dash' | null;
  format: StreamFormat;
  /** The addon row's runtime, to catch a preview served under a full-length row. */
  durationSec: number | null;
  configId: string;
  sourceName: string;
  trackId: string;
  /** Not what was asked for (lossy when lossless was wanted): a floor, used if nothing better turns up. */
  belowRequest: boolean;
  // GRIFFIN: preserve ScoredMatch for cross-source same-recording Hi-Res guard
  match?: ScoredMatch<MatchCandidate>;
}

/** Search rows asked for per query (MATCH_CANDIDATES), rows opened per source (STREAM_ATTEMPTS). */
const MATCH_CANDIDATES = 15;
const STREAM_ATTEMPTS = 3;
/** Runtimes this close are one recording (SAME_RECORDING_SEC). */
const SAME_RECORDING_SEC = 3;

// ── Track keys: an addon row in the queue ────────────────────────────────────

const PREFIX = 'src:';
const SEPARATOR = '::';

/** An addon row's id as it travels through the queue, in place of a YouTube video id (SourceRegistry.trackKey). */
export const trackKey = (configId: string, trackId: string) => `${PREFIX}${configId}${SEPARATOR}${trackId}`;

export function parseTrackKey(key: string): { configId: string; trackId: string } | null {
  if (!key.startsWith(PREFIX)) return null;
  const at = key.indexOf(SEPARATOR, PREFIX.length);
  if (at < 0) return null;
  return { configId: key.slice(PREFIX.length, at), trackId: key.slice(at + SEPARATOR.length) };
}

// GRIFFIN: recognize both custom `src:` keys and built-in `lossless:{tidal|qobuz}:` keys
export const isAddonKey = (key: string) => key.startsWith(PREFIX) || isLosslessKey(key);

/** Rows recently handed over, by key: their runtime and their own `streamURL`, needed after the fact. */
const rows = new Map<string, AddonTrack>();
function remember(configId: string, row: AddonTrack) {
  if (rows.size > 256) rows.clear();
  rows.set(trackKey(configId, row.id), row);
}

// ── Opening a stream ───────────────────────────────────────────────────────────

/** A URL the player may open: http(s), and not the doubled origin some backends hand out. */
function malformed(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true;
  return url.indexOf(parsed.origin, parsed.origin.length) >= 0;
}

/** Everything between a URL the addon named and one the player may open (AddonSource.openable). */
function openable(source: AddonConfig, trackId: string, answer: AddonStream, url: string): ResolvedAddonStream | null {
  const name = addonName(source);
  if (malformed(url)) {
    trackLog.w(`${name}: malformed URL for ${trackId}; skipping it`);
    return null;
  }
  if (answer.isEncrypted) {
    trackLog.w(`${name}: ${trackId} came back encrypted, which BitChord never asks for; passing`);
    return null;
  }
  const format = formatOf(answer, url);
  const refusal = unplayable(format);
  if (refusal) {
    trackLog.w(`${name}: answered with ${summary(format)}, but ${refusal}; passing`);
    return null;
  }
  return {
    url,
    transport: answer.transport,
    format,
    durationSec: rows.get(trackKey(source.id, trackId))?.durationSec ?? null,
    configId: source.id,
    sourceName: name,
    trackId,
    belowRequest: false,
  };
}

/** The stream for one of [source]'s own ids: `/stream`, else the search row's own URL (AddonSource.stream). */
async function streamOf(source: AddonConfig, trackId: string, stereoOnly = false): Promise<ResolvedAddonStream | null> {
  const name = addonName(source);
  const client = clientFor(source);
  const fromRow = () => {
    const row = rows.get(trackKey(source.id, trackId));
    if (!row?.streamURL) return null;
    trackLog.d(`${name}: using the search row's own URL for ${trackId}`);
    return openable(source, trackId, { ...emptyStream, url: row.streamURL, format: row.format, qualityText: row.format }, row.streamURL);
  };
  let answer: AddonStream;
  try {
    answer = await client.stream(trackId, stereoOnly);
  } catch (error) {
    if (!(error instanceof AddonNotFound)) trackLog.w(`${name}: stream failed for ${trackId}: ${describe(error)}`);
    return fromRow();
  }
  if (!answer.url) {
    // The addon's own words, when it gave any: some name a setting to fix on its setup page.
    trackLog.w(`${name}: no stream for ${trackId}${answer.error ? `: ${answer.error}` : ''}`);
    return fromRow();
  }
  return openable(source, trackId, answer, answer.url);
}

const emptyStream: AddonStream = {
  url: '',
  format: '',
  qualityText: '',
  statedCodec: null,
  statedContainer: null,
  mimeType: null,
  transport: null,
  isEncrypted: false,
  sampleRateHz: null,
  bits: null,
  kbps: null,
  isDolbyAtmos: false,
  error: null,
};

// ── Matching a queued track ──────────────────────────────────────────────────────

const candidate = (row: AddonTrack): MatchCandidate => ({
  title: row.title,
  artist: row.artist,
  durationSec: row.durationSec,
  album: row.album || null,
  // GRIFFIN: propagate candidate explicit flag (null when unknown) into TrackMatcher (P1-8)
  explicit: row.explicit ?? null,
});

// GRIFFIN: same-recording Hi-Res peer guard (DesktopSourceRegistry.preferredScored)
export function preferredScored<T extends MatchCandidate & { row: AddonTrack }>(
  matches: ScoredMatch<T>[],
  target: MatchTarget,
  sameLengthSec: number,
  wantsLossless = true,
): ScoredMatch<T>[] {
  const eligible = eligibleRows(matches, target, sameLengthSec);
  if (!wantsLossless) return eligible;
  const rank = (m: AddonTrack) =>
    m.isDolbyAtmos ? -1 : qualityTier(`${m.audioQuality} ${m.format}`) !== 'LOSSLESS' ? 0 : m.isHiRes ? 2 : 1;
  return preferredRows(eligible, (c) => rank(c.row));
}

/** Segmented (DASH/HLS) copies a download can assemble into one file. */
const DOWNLOADABLE_SEGMENTED_CODECS = new Set(['flac', 'alac', 'aac', 'he-aac', 'm4a', 'mp4']);

/** Whether [source] lets its songs be saved: its manifest's `allowDownloads`, read fresh; unreadable counts as allowed. */
async function downloadPermitted(source: AddonConfig): Promise<boolean> {
  try {
    const manifest = await clientFor(source).manifest();
    recordPolicy(source.id, manifest);
    return manifest.downloadsAllowed;
  } catch {
    return source.downloadsAllowed !== false;
  }
}

/** One addon's copy of [target], held to the direct-stream bar (SourceResolver.matchAndStream + streamBest). */
async function matchAndStream(
  source: AddonConfig,
  target: MatchTarget,
  signal?: AbortSignal,
  opts: { forDownload?: boolean; requireLossless?: boolean } = {},
): Promise<ResolvedAddonStream | null> {
  // GRIFFIN: unnamed artist guard — keep YouTube original, never substitute via addon
  if (isUnnamed(target.artist)) return null;
  const client = clientFor(source);
  const name = addonName(source);
  // Refreshes the stored policy (auth, quality choices) from the cached manifest, as the phone does per request.
  void client.manifest().then((m) => recordPolicy(source.id, m), () => {});

  type RowCandidate = MatchCandidate & { row: AddonTrack };
  const strict = target.durationSec != null;
  const slack = lengthSlackSec();
  let failed = false;

  const searchWith = async (
    asked: MatchTarget,
    lengthLimit: number,
    requireTargetArtist = false,
  ): Promise<ScoredMatch<RowCandidate>[]> => {
    for (const query of queries(asked)) {
      if (signal?.aborted) return [];
      let found: AddonTrack[];
      try {
        found = await client.search(query, asked.title, asked.artist ?? '');
      } catch (error) {
        failed = true;
        trackLog.w(`${name}: search failed: ${describe(error)}`);
        return [];
      }
      const usable = found.filter((r) => r.id && r.title).slice(0, MATCH_CANDIDATES);
      usable.forEach((row) => remember(source.id, row));
      let matches = rankedForSource(
        usable.map((row): RowCandidate => ({ ...candidate(row), row })),
        asked,
      );
      // The bar for standing in for one recording: the same runtime, to the second or so.
      if (strict) {
        const outside = matches.filter((m) => !withinSeconds(m.candidate, target, lengthLimit));
        if (outside.length) {
          trackLog.d(`${name}: ${outside.length} match(es) for '${asked.title}' outside ±${lengthLimit}s of ${target.durationSec}s`);
        }
        matches = matches.filter((m) => withinSeconds(m.candidate, target, lengthLimit));
      }
      // GRIFFIN: enforce original target artist agreement when required, including timed fallbacks (P1-7)
      if (requireTargetArtist) {
        matches = matches.filter((m) => sharesArtist(target.artist ?? '', m.candidate.artist));
      }
      if (matches.length) return matches;
    }
    return [];
  };

  let matches = await searchWith(target, slack);

  // GRIFFIN: multilingual OriginalNames fallback when localized/CJK search returns 0 matches
  if (!matches.length && !failed && !signal?.aborted) {
    const targetArtist = target.artist ?? '';
    const targetArtistHasLatin = hasFilingLatin(normalize(targetArtist));
    await forCrossCatalogue({
      videoId: target.videoId,
      title: target.title,
      artist: targetArtist,
      durationSec: target.durationSec,
      // Never await Tier 3 on realtime playback; only allow on offline/download paths.
      allowTier3: Boolean(opts.forDownload),
      signal,
      onCandidate: async (alt, meta) => {
        if (isUnnamed(alt.artist)) return false;
        const verifiedByVideoId = meta?.verifiedByVideoId === true;
        const sharesOriginalArtist = sharesArtist(targetArtist, alt.artist);
        // GRIFFIN: require verified artist or exact same-videoId basis before adopting an alternate artist (P1-7)
        if (!verifiedByVideoId && !sharesOriginalArtist && targetArtistHasLatin) return false;
        const altTarget: MatchTarget = { ...target, title: alt.title, artist: alt.artist };
        const requireTargetArtist = !strict || sharesOriginalArtist;
        matches = await searchWith(altTarget, FALLBACK_LENGTH_SEC, requireTargetArtist);
        if (matches.length) {
          trackLog.d(`${name}: '${target.title}' -> '${alt.title}' / '${alt.artist}' matched`);
        }
        return matches.length > 0 || failed;
      },
    });
  }

  if (!matches.length) return null;

  const ordered = preferredScored(matches, target, strict ? Math.max(SAME_RECORDING_SEC, slack) : SAME_RECORDING_SEC, true);
  const top = ordered.reduce<ScoredMatch<RowCandidate> | null>(
    (best, cur) => (!best || compareConfidence(cur, best) < 0 ? cur : best),
    null,
  );
  let floor: ResolvedAddonStream | null = null;
  for (const entry of ordered.slice(0, STREAM_ATTEMPTS)) {
    if (signal?.aborted) return null;
    if (floor && top && !canCompareQualityWith(entry, top)) break;
    const match = entry.candidate.row;
    const stream = await streamOf(source, match.id);
    if (!stream) continue;
    if (opts.forDownload && stream.transport && !DOWNLOADABLE_SEGMENTED_CODECS.has(stream.format.codec ?? '')) continue;
    const served = stream.format;
    if (opts.requireLossless && isLossless(served) !== true) continue;
    const withMatch: ResolvedAddonStream = {
      ...stream,
      match: { ...entry, candidate: candidate(match) },
    };
    if (isLossless(served) === true || statesNothingLossy(served)) {
      trackLog.d(`${name} matched '${match.title}' by '${match.artist}' (${match.durationSec ?? '?'}s) → ${summary(served)}`);
      return withMatch;
    }
    trackLog.d(`${name} offered ${summary(served)} for '${match.title}'; looking further`);
    if (!floor || isBetter(served, floor.format)) floor = { ...withMatch, belowRequest: true };
  }
  return floor;
}

/**
 * The addon copy of [target], or null when no enabled addon has it. Every
 * addon is asked at once; the first acceptable answer in list order wins, so
 * two addons cost the quicker one's time when the first has nothing.
 *
 * [exclude] leaves one addon out: a quality upgrade doesn't ask the addon
 * already serving the track the question it has answered (SourceResolver.upgradeFor's servedBy).
 */
export async function addonStreamFor(
  target: MatchTarget,
  signal?: AbortSignal,
  {
    exclude = null,
    forDownload = false,
    requireLossless = false,
  }: { exclude?: string | null; forDownload?: boolean; requireLossless?: boolean } = {},
): Promise<ResolvedAddonStream | null> {
  // GRIFFIN: ensure built-in lossless snapshot is loaded alongside custom addons
  await Promise.all([ensureAddonsLoaded(), ensureLosslessLoaded()]);
  // GRIFFIN: skip all addon matching when target artist is unnamed
  if (!useAddons.getState().playFromAddons || !target.title.trim() || target.isVideo || isUnnamed(target.artist)) return null;
  let sources = activeAddons().filter((source) => source.id !== exclude);
  // An addon that does not allow downloads is never asked for a copy to save.
  if (forDownload && sources.length) {
    const allowed = await Promise.all(sources.map((source) => downloadPermitted(source)));
    sources = sources.filter((_, i) => allowed[i]);
  }
  // GRIFFIN: include verified built-in Tidal & Qobuz providers with same-recording Hi-Res peer selection
  const builtIn = activeLosslessProviders().filter((provider) => losslessConfigId(provider.id) !== exclude);
  if (!sources.length && !builtIn.length) return null;
  const builtInRun: Promise<ResolvedAddonStream | null> | null = builtIn.length
    ? Promise.all(
        builtIn.map((provider) =>
          matchAndStreamLossless(provider.id, target, signal, { forDownload, requireLossless }).catch(() => null),
        ),
      ).then((results) => {
        const valid = results.filter((r): r is ResolvedAddonStream => r !== null);
        if (!valid.length) return null;
        const scored = valid.flatMap((stream) => (stream.match ? [{ match: stream.match, stream }] : []));
        if (scored.length) {
          const picked = selectBestAvailable(scored);
          if (picked) return picked.stream;
        }
        return valid.reduce((best, next) => (isBetter(next.format, best.format) ? next : best));
      })
    : null;
  const customRuns = sources.map((source) => matchAndStream(source, target, signal, { forDownload, requireLossless }).catch(() => null));
  const runs = builtInRun ? [builtInRun, ...customRuns] : customRuns;
  const answers: (ResolvedAddonStream | null | undefined)[] = runs.map(() => undefined);
  return new Promise((resolve) => {
    const settle = () => {
      // The highest-ranked acceptable answer, once everything ranked above it has answered.
      for (let i = 0; i < answers.length; i++) {
        const answer = answers[i];
        if (answer === undefined) return;
        if (answer && !answer.belowRequest) return resolve(answer);
      }
      // GRIFFIN: compare quality across addons only among same-recording peers
      const scored = answers.flatMap((answer) => (answer?.match ? [{ match: answer.match, stream: answer }] : []));
      if (scored.length) {
        const picked = selectBestAvailable(scored);
        if (picked) return resolve(picked.stream);
      }
      let best: ResolvedAddonStream | null = null;
      for (const answer of answers) if (answer && (!best || isBetter(answer.format, best.format))) best = answer;
      resolve(best);
    };
    runs.forEach((run, i) =>
      void run.then((answer) => {
        answers[i] = answer;
        settle();
      }),
    );
  });
}

/** The stream for an addon row the listener picked (a `src:` or `lossless:` key), or null. */
export async function streamForKey(key: string, opts: { fresh?: boolean; forDownload?: boolean } = {}): Promise<ResolvedAddonStream | null> {
  // GRIFFIN: handle built-in `lossless:{tidal|qobuz}:{id}` keys
  if (isLosslessKey(key)) {
    await ensureLosslessLoaded();
    return streamLosslessForKey(key);
  }
  await ensureAddonsLoaded();
  const parsed = parseTrackKey(key);
  const source = parsed && addonById(parsed.configId);
  if (!parsed || !source) return null;
  if (opts.forDownload && !(await downloadPermitted(source))) throw new Error(`${addonName(source)} does not allow downloads`);
  if (opts.fresh) clientFor(source).clearCompletedTrackCalls();
  // A stereo row picked by hand stays stereo: no Atmos hint to swap it for the immersive sibling.
  const row = rows.get(key);
  return streamOf(source, parsed.trackId, !row?.isDolbyAtmos);
}

/** Rows for the Addons search: every enabled addon at once, each addon's rows in its own order. */
export async function searchAddons(query: string): Promise<{ key: string; row: AddonTrack; source: AddonConfig }[]> {
  // GRIFFIN: include verified built-in Tidal & Qobuz rows alongside custom addons
  await Promise.all([ensureAddonsLoaded(), ensureLosslessLoaded()]);
  const sources = activeAddons();
  const [builtInAnswers, customAnswers] = await Promise.all([
    searchBuiltInLossless(query),
    Promise.all(
      sources.map((source) =>
        clientFor(source)
          .search(query)
          .then((found) => found.filter((r) => r.id && r.title).map((row) => ({ row, source })))
          .catch((error: unknown) => {
            trackLog.w(`${addonName(source)}: search failed: ${describe(error)}`);
            return [];
          }),
      ),
    ),
  ]);
  const custom = customAnswers.flat().map(({ row, source }) => {
    remember(source.id, row);
    return { key: trackKey(source.id, row.id), row, source };
  });
  return [...builtInAnswers, ...custom];
}

/**
 * The next track's first search, asked while this one plays: searches are kept
 * ten minutes, so the track starts on a stream lookup alone. Stream URLs aren't
 * fetched ahead: they expire, and a skipped track would waste the addon's work.
 */
export async function warmAddonSearch(target: MatchTarget): Promise<void> {
  await Promise.all([ensureAddonsLoaded(), ensureLosslessLoaded()]);
  // GRIFFIN: do not pre-warm addon searches for unnamed artists
  if (!useAddons.getState().playFromAddons || isUnnamed(target.artist)) return;
  const query = queries(target)[0];
  if (!query) return;
  // GRIFFIN: warm built-in lossless search cache alongside custom addons
  warmLosslessSearch(target);
  for (const source of activeAddons()) void clientFor(source).search(query, target.title, target.artist ?? '').catch(() => {});
}

/** Forgets completed lookups so an explicit retry asks the addons again. */
export function clearAddonLookups(): void {
  // GRIFFIN: clear built-in lossless lookup cache too
  clearLosslessLookups();
  for (const source of activeAddons()) clientFor(source).clearCompletedTrackCalls();
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
