import { collectGarbage } from '@/lib/gc';
import { SabrStreamingAdapter } from 'googlevideo/sabr-streaming-adapter';
import { buildSabrFormat } from 'googlevideo/utils';
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { Constants, Utils, YT, type Innertube } from 'youtubei.js/web';
import { timed, trackLog } from '../trackLog';
import { resolveLocalDownload, type ResolvedLocalDownload } from '../downloadedStore';
import { botguard } from './botguard';
import { config } from '@/config';
import { desktop } from '@/desktop';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import {
  clearExclusiveFallbackReason,
  isEligibleAddonStreamForExclusive,
  isExclusiveAudioRequested,
  openExclusivePreparedPayload,
  prepareExclusiveAddonPayload,
  releaseExclusiveSession,
  setActiveExclusivePlayhead,
  startExclusiveForAddon,
} from '@/playback/exclusiveTransport';
import { isContainerOnly, isLossless, summary } from '@/addons/format';
import { mimeTypeFor, MEDIA_SCHEME, proxied } from '@/addons/media';
import { addonStreamFor, clearAddonLookups, isAddonKey, streamForKey, type ResolvedAddonStream } from '@/addons/resolve';
import { activeAddons, ensureAddonsLoaded, lengthSlackSec, useAddons } from '@/addons/store';
// GRIFFIN: built-in Tidal & Qobuz lossless active check, session failure LRU, 15m cutoff, and miss reasons
import {
  clearLosslessMiss,
  clearSessionFailuresForTrack,
  exceedsSubstituteDurationLimit,
  noteLosslessMiss,
  noteSessionSourceFailed,
} from '@/griffin/lossless/losslessResolve';
import { ensureLosslessLoaded, hasActiveLosslessProviders } from '@/griffin/lossless/losslessStore';
import {
  allowUpgrades,
  beginUpgrade,
  endUpgrade,
  isPinned,
  // GRIFFIN: unnamed artist guard on upgrade path
  isUpgradeAllowedForArtist,
  noteNothingBetter,
  pin,
  refuseUpgrades,
  sameRecording,
  targetDuration,
  unpin,
  upgradesRefused,
  useUpgrades,
  worthSwapping,
} from '@/addons/upgrade';
import { getInnertube, getSignedInnertube, renewAnonymousSession } from './innertube';
import { premiumRouteActive } from './premium';
import {
  CLIENT_ATTEMPTS,
  usesWebPo,
  excludeClient,
  playerRequest,
  resolvePlayer,
  UnplayableError,
  type PlayerClientName,
  type ResolvedPlayer,
} from './resolver';
import { ShakaPlayerAdapter } from './ShakaPlayerAdapter';

/** What the engine knows about the track it loaded. */
export interface LoadedTrack {
  videoId: string;
  title: string;
  author: string;
  durationSec: number;
  /** Largest first. */
  thumbnails: { url: string; width: number; height: number }[];
  /** The YouTube client it streams through, or the addon's name. */
  client: PlayerClientName | string;
  /** Set when an addon serves the audio rather than YouTube. */
  addon: { configId: string; name: string; trackId: string } | null; // GRIFFIN: trackId tells two releases' sounds apart
  /** The audio format actually selected, e.g. "251 opus 140kbps". */
  format: string;
  /** The same, field by field, for stats for nerds. */
  stream: StreamStats;
  loudnessDb: number | null;
}

/** What stats for nerds shows about the audio stream (the phone's NerdStats.Snapshot). */
export interface StreamStats {
  /** "Opus", "AAC". */
  codec: string | null;
  itag: string | null;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  /** Lossless addon streams say it; YouTube's never do. */
  bitDepth?: number | null;
  /** "direct" (googlevideo URLs, by range), "SABR", an addon stream, or a local downloaded file. */
  mode: 'direct' | 'SABR' | 'addon' | 'local';
}

/** What the queue knows about a track: enough to find it on an addon. */
export interface TrackMeta {
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  artworkUrl: string | null;
  // GRIFFIN: propagate explicit flag (null when unknown) into TrackMatcher (P1-8)
  isExplicit?: boolean | null;
}

/**
 * With Direct Source Stream on, how long a track waits for the addons before
 * it starts on YouTube (DirectSourceGate.LOOKUP_TIMEOUT_MS). A limit on the
 * wait, not the lookup: it runs on, and swaps in if it lands later.
 */
const LOOKUP_TIMEOUT_MS = 15_000;

export interface LoadOptions {
  startSec?: number;
  autoplay?: boolean;
  /** The queue's metadata for a YouTube Music track: what its addon copy is looked for with. */
  meta?: TrackMeta | null;
  /** In a Listen Together party: Direct Source Stream stays off, as on the phone, so a sync never waits on an addon. */
  inParty?: boolean;
  /** YouTube's own copy only: a revert, or a substitute that broke. */
  youtubeOnly?: boolean;
  /** A music video, heard for its own audio: no addon stands in for it, then or later. */
  isVideo?: boolean;
  /** True when preloading onto the spare deck while another track plays: defers mid-song upgrades until promoted. */
  prefetch?: boolean;
  /** AutoMix's preload: how long an addon's copy is waited for. GRIFFIN: at most, with Direct Source Stream on as well. */
  preferAddonWaitMs?: number;
  /** False on a deck that has to stay on its element (AutoMix, a blend): no Bit-Perfect exclusive output. */
  allowExclusive?: boolean;
}

/** One track's addon lookup, shared between the start of playback and its second look. */
interface Lookup {
  promise: Promise<ResolvedAddonStream | null>;
  settled: boolean;
  value: ResolvedAddonStream | null;
}

// GRIFFIN: include videoId for Tier 1 YouTube Music hl=en OriginalNames lookup and isExplicit for TrackMatcher (P1-8)
const targetOf = (meta: TrackMeta, videoId?: string) => ({
  title: meta.title,
  artist: meta.artist,
  album: meta.album,
  durationSec: meta.durationSec,
  isExplicit: meta.isExplicit ?? null,
  ...(videoId ? { videoId } : {}),
});

/** A music video's picture: a video-only DASH manifest over the same response's direct URLs. */
export interface VideoStream {
  videoId: string;
  manifest: string;
  /** Width over height of the largest rendition, e.g. 16/9. */
  aspect: number;
  /** Every height the response offers, largest first: what the quality switcher lists. */
  heights: number[];
}

/**
 * A square picture is YouTube's art track (a song): the album artwork as a
 * still video. Only a wider picture is a music video worth playing.
 */
const MIN_VIDEO_ASPECT = 1.2;

/**
 * How changing a playing song's source over two decks went.
 * - `cutover`: the spare deck holds the next song, so swap on this deck instead.
 * - `busy`: a fade is using the decks. Ask again shortly.
 * - GRIFFIN `cancelled`: a seek or a pause ended it, or another song is on its way. Ask again, if this one still plays.
 * - GRIFFIN `slow`: the copy loaded but had nothing to play in time. No fault of its source; a few more tries.
 * - GRIFFIN `deferred`: AutoMix has the deck; the upgrade is kept for promotePrefetched.
 */
export type SourceMergeResult = 'merged' | 'cancelled' | 'busy' | 'slow' | 'cutover' | 'deferred' | 'failed';

/** How often, and how many times, a swap that something was in the way of is tried again. */
const MERGE_RETRY_MS = 1_500;
const MERGE_RETRIES = 20;
/** GRIFFIN: a slow try has downloaded for nothing beside the playing song, so it counts for this many. */
const SLOW_MERGE_COST = 7;

export class SupersededError extends Error {
  override readonly name = 'SupersededError';
}

/** How long to wait before re-asking after the server sent no media (its backoffs measured 0-2s). */
const RETRY_STREAMING_SECONDS = 2;

/** Waiting longer than this for the first audio means the client's stream isn't going to start. */
const FIRST_AUDIO_TIMEOUT_MS = 15_000;
/** GRIFFIN: failed requests in a row (about 3 s apart), with nothing left to play, before a SABR stream is given up on. */
const STARVED_ERRORS = 4;

/** Nothing has been streamed since the app started. The first song starts on YouTube, whatever else is looked for. */
let coldStartPending = true;
let warming: Promise<void> | null = null;

export function resetColdStartForTests(pending = true): void {
  coldStartPending = pending;
}

/** Readies the sessions, BotGuard and the lossless sources before a song asks for them. Safe to call often. */
export function warmYouTubePlayback(): Promise<void> {
  warming ??= Promise.allSettled([
    getInnertube(),
    botguard.init().catch((error: unknown) => trackLog.w(`BotGuard warm-up failed (${describe(error)})`)),
    ...(premiumRouteActive() ? [getSignedInnertube()] : []),
    ...(config.desktop ? [ensureAddonsLoaded(), ensureLosslessLoaded()] : []), // GRIFFIN: the built-in sources too
  ])
    .then(() => {})
    .finally(() => (warming = null));
  return warming;
}

/**
 * YouTube playback in the browser (prompt §5.2): a player request through
 * YouTube.js, then audio only through Shaka, from the response's direct URLs
 * when it has them (VISIONOS does, and that's what plays; see
 * docs/youtube-playback.md) and over SABR through googlevideo otherwise.
 *
 * One engine, one `<audio>` element. Loading a new track supersedes whatever
 * was loading before. A client that fails to stream is excluded for the track
 * and the next one in the walk is tried, at the same position.
 */
export class YouTubeEngine {
  readonly audio: HTMLAudioElement;
  private player: shaka.Player | null = null;
  private adapter: SabrStreamingAdapter | null = null;
  private yt: Innertube | null = null;
  private generation = 0;
  private loading = false;
  /** GRIFFIN: the revert still loading, for telling it from one of an earlier song. */
  private reverting: object | false = false;
  private current: { videoId: string; client: PlayerClientName; signed: boolean } | null = null;
  /** The response the playing track streams from, when it has direct URLs; the video picture comes from it too. */
  private direct: ResolvedPlayer | null = null;
  /** GRIFFIN: googlevideo's refusal of the stream still being loaded: [firstAudio] needn't wait for its timeout. */
  private loadRefused: { error: shaka.util.Error | null; raise: (() => void) | null } = { error: null, raise: null };
  /** GRIFFIN: how often in a row the SABR stream failed with nothing buffered ahead, and where the buffer ended. */
  private starved = { errors: 0, end: -1 };
  /** An addon stream is loaded: Shaka's requests go through bitchord-media:// (addons/media.ts). */
  private proxyMedia = false;
  /** The addon stream playing, for recovering from its failure. */
  private addonPlaying: {
    key: string;
    configId: string;
    trackId: string; // GRIFFIN
    sourceName: string;
    meta: TrackMeta | null;
    retried: boolean;
  } | null = null;
  /** A YouTube Music track playing YouTube's own copy: what a second look searches with, and the bitrate it has to beat. */
  private onYouTube: { videoId: string; meta: TrackMeta; kbps: number | null } | null = null;
  /** A local downloaded audio file is attached directly to this.audio (Shaka detached). */
  private localPlaying = false;
  /** Native Bit-Perfect exclusive playback state when desktop exclusive output drives this deck directly. */
  private exclusiveSession: {
    durationSec: number;
    currentTimeSec: number;
    syncedAtMs: number;
    paused: boolean;
    clockFlowing: boolean;
    hasFlowSignal: boolean;
    sampleRateHz: number;
    bitDepth: number;
    channels: number;
  } | null = null;
  /** Guards against stale pre-seek IPC snapshots snapping the playhead backward right after seekControl(). */
  private lastExclusiveSeek: { atMs: number; sec: number } | null = null;
  /** Cancels any in-flight addon segment download for exclusive mode when superseded or stopped. */
  private exclusiveFetchAbort: AbortController | null = null;
  /** Deferred second look for a track preloaded onto the back deck until it becomes active. */
  private deferredSecondLook: {
    videoId: string;
    meta: TrackMeta;
    kbps: number | null;
    inFlight: Promise<ResolvedAddonStream | null> | null;
  } | null = null;
  /** Whether the loaded track may go to exclusive output, now or by a later upgrade. */
  private allowExclusive = true;
  /** Stops the loaded track's addon lookup and second look; a new load, a stop, or a revert ends them. */
  private trackAbort: AbortController | null = null;
  private preferredCodecs: string[];

  /** Raised when a track can't be played at all, after every fallback. */
  onFatal: (videoId: string, message: string, permanent: boolean) => void = () => {};
  /** Raised when the engine moved a track to another client mid-playback. */
  onRecovered: (track: LoadedTrack) => void = () => {};
  /** Optional dual-deck equal-power crossfade hook for upgrading seamlessly from normal to lossless. */
  onMergeSource: ((videoId: string, meta: TrackMeta, stream: ResolvedAddonStream) => Promise<SourceMergeResult>) | null = null;
  /** The same way back: from an addon's stream to YouTube's own. */
  onRevertSource: ((videoId: string, meta: TrackMeta | null) => Promise<SourceMergeResult>) | null = null;
  /** GRIFFIN: what keeps this deck from changing its source right now, exclusive output included. */
  swapBlocked: (videoId: string) => 'cancelled' | 'busy' | 'deferred' | null = () => null;
  /** GRIFFIN: ends the fade or AutoMix blend this deck is in front of, for a change of source that won't wait. */
  endBlend: () => void = () => {};
  onAudioSource: (videoId: string, from: ResolvedAddonStream | null, sec: number) => void = () => {}; // GRIFFIN: about to be heard; null: YouTube's own

  isExclusiveActive(): boolean {
    return this.exclusiveSession !== null;
  }

  isLoading(): boolean {
    return this.loading;
  }

  currentTimeSec(): number {
    if (!this.exclusiveSession) return this.audio.currentTime;
    const { currentTimeSec, syncedAtMs, paused, clockFlowing, durationSec } = this.exclusiveSession;
    if (paused || !clockFlowing) return currentTimeSec;
    const elapsed = Math.min(0.25, Math.max(0, (performance.now() - syncedAtMs) / 1000));
    const next = currentTimeSec + elapsed;
    return durationSec > 0 ? Math.min(durationSec, next) : next;
  }

  durationSec(): number {
    if (this.exclusiveSession) return this.exclusiveSession.durationSec;
    return Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : 0;
  }

  isPaused(): boolean {
    return this.exclusiveSession ? this.exclusiveSession.paused : this.audio.paused;
  }

  syncExclusiveSnapshot(snap: { currentTimeSec: number; durationSec: number; paused: boolean; clockFlowing?: boolean }): void {
    if (!this.exclusiveSession) return;
    const now = performance.now();
    if (this.lastExclusiveSeek) {
      const age = now - this.lastExclusiveSeek.atMs;
      if (age < 350 && Math.abs(snap.currentTimeSec - this.lastExclusiveSeek.sec) > 0.35) {
        return;
      }
      if (age >= 350) this.lastExclusiveSeek = null;
    }
    if (snap.durationSec > 0) this.exclusiveSession.durationSec = snap.durationSec;
    this.exclusiveSession.paused = snap.paused;
    if (typeof snap.clockFlowing === 'boolean') {
      this.exclusiveSession.hasFlowSignal = true;
      this.exclusiveSession.clockFlowing = snap.clockFlowing;
    }
    if (snap.paused || !this.exclusiveSession.clockFlowing) {
      this.exclusiveSession.currentTimeSec = snap.currentTimeSec;
      this.exclusiveSession.syncedAtMs = now;
      return;
    }
    // Keep the interpolated playhead monotonic across minor IPC transit jitter so LyricClock stays locked at 1.0x.
    const predicted = this.currentTimeSec();
    const diff = snap.currentTimeSec - predicted;
    if (diff < 0 && diff > -0.045) {
      this.exclusiveSession.currentTimeSec = predicted * 0.85 + snap.currentTimeSec * 0.15;
    } else {
      this.exclusiveSession.currentTimeSec = snap.currentTimeSec;
    }
    this.exclusiveSession.syncedAtMs = now;
  }

  playControl(): Promise<void> {
    if (this.exclusiveSession) {
      this.exclusiveSession.paused = false;
      this.exclusiveSession.syncedAtMs = performance.now();
      return desktop?.exclusiveAudio?.resume() ?? Promise.resolve();
    }
    this.audio.muted = false;
    return this.audio.play();
  }

  pauseControl(): void {
    if (this.exclusiveSession) {
      this.exclusiveSession.currentTimeSec = this.currentTimeSec();
      this.exclusiveSession.syncedAtMs = performance.now();
      this.exclusiveSession.paused = true;
      if (this.exclusiveSession.hasFlowSignal) this.exclusiveSession.clockFlowing = false;
      void desktop?.exclusiveAudio?.pause();
      return;
    }
    this.audio.pause();
  }

  seekControl(seconds: number): void {
    const limit = this.durationSec();
    const clamped = Math.max(0, limit > 0 ? Math.min(seconds, limit) : seconds);
    if (this.exclusiveSession) {
      this.exclusiveSession.currentTimeSec = clamped;
      this.exclusiveSession.syncedAtMs = performance.now();
      if (this.exclusiveSession.hasFlowSignal) this.exclusiveSession.clockFlowing = false;
      this.lastExclusiveSeek = { atMs: performance.now(), sec: clamped };
      void desktop?.exclusiveAudio?.seek(clamped);
      this.audio.dispatchEvent(new Event('seeked'));
      return;
    }
    this.audio.currentTime = clamped;
  }

  clearExclusiveSession(stopHardware = true): void {
    this.exclusiveFetchAbort?.abort();
    this.exclusiveFetchAbort = null;
    this.lastExclusiveSeek = null;
    if (!this.exclusiveSession) return;
    this.exclusiveSession = null;
    setActiveExclusivePlayhead(null);
    if (stopHardware) void releaseExclusiveSession();
  }

  async clearExclusiveSessionAsync(stopHardware = true): Promise<void> {
    this.exclusiveFetchAbort?.abort();
    this.exclusiveFetchAbort = null;
    this.lastExclusiveSeek = null;
    if (!this.exclusiveSession) return;
    this.exclusiveSession = null;
    setActiveExclusivePlayhead(null);
    if (stopHardware) await releaseExclusiveSession();
  }

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
    // Opus (itag 251) when the browser can decode it in MSE, AAC (140)
    // otherwise, which is Safari: unsupported, but it must not crash.
    const opus = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/webm; codecs="opus"');
    this.preferredCodecs = opus ? ['opus', 'mp4a'] : ['mp4a'];
  }

  private async ensurePlayer(): Promise<shaka.Player> {
    if (this.player) {
      if (!this.player.getMediaElement()) await this.player.attach(this.audio);
      return this.player;
    }
    shaka.polyfill.installAll();
    if (!shaka.Player.isBrowserSupported()) throw new Error('This browser can’t play YouTube streams (no Media Source Extensions)');
    const player = new shaka.Player();
    player.configure({
      manifest: { disableVideo: true, disableText: true, disableThumbnails: true },
      abr: { enabled: false },
      preferredAudioCodecs: this.preferredCodecs,
      // Based on Kira's streaming settings, with one measured change.
      //
      // The SABR server paces delivery and answers requests past what it's
      // willing to send with no media; Shaka treats those as failures. Kira
      // lets Shaka retry them (8 attempts, exponential backoff), but a Shaka
      // retry re-sends the same request object, and googlevideo builds the
      // SABR body once, in a request filter. So every retry replays a stale
      // body: the old player time and the cold-start PO token minted before
      // the real one was ready (measured: retries a minute later still carried
      // the body built at 0.4s). With no Shaka-level retries, the failure
      // callback restarts streaming instead, which builds a fresh request.
      streaming: {
        bufferingGoal: 45,
        rebufferingGoal: 0.5,
        stallSkip: 0,
        bufferBehind: 30,
        retryParameters: { maxAttempts: 1, baseDelay: 1000, backoffFactor: 1, fuzzFactor: 0.5, timeout: 30_000 },
        // A refusal is handled by moving to the next client (onShakaError);
        // retrying it would only collect more 403s.
        failureCallback: (error: shaka.util.Error) => {
          if (!isRefusal(error)) player.retryStreaming(RETRY_STREAMING_SECONDS);
        },
      },
    });
    await player.attach(this.audio);
    // Addon media goes through the desktop app (addons/media.ts); YouTube's never does.
    player.getNetworkingEngine()?.registerRequestFilter((_type, request) => {
      if (this.proxyMedia) request.uris = request.uris.map(proxied);
    });
    player.addEventListener('error', (event) => this.onShakaError((event as unknown as { detail: shaka.util.Error }).detail));
    this.player = player;
    return player;
  }

  /** Pays the cold costs before the first tap (InnerTubeXResolver.warm): the session, the player script, BotGuard. */
  async warm(): Promise<void> {
    await warmYouTubePlayback();
  }

  /**
   * Loads [videoId] and starts it at [startSec]. Resolves once audio is
   * actually flowing; rejects with [UnplayableError] for a settled "no",
   * [SupersededError] if another load replaced this one.
   */
  async load(
    videoId: string,
    {
      startSec = 0,
      autoplay = true,
      meta = null,
      inParty = false,
      youtubeOnly = false,
      isVideo = false,
      prefetch = false,
      preferAddonWaitMs,
      allowExclusive = true,
    }: LoadOptions = {},
  ): Promise<LoadedTrack> {
    const generation = ++this.generation;
    this.loading = true;
    this.allowExclusive = allowExclusive;
    /** GRIFFIN: the lossless copy that a cold start didn't wait for, for when YouTube has nothing to play. */
    let insteadOfYouTube: (() => Promise<LoadedTrack | null>) | null = null;
    this.abandonTrack();
    const started = performance.now();
    trackLog.i(`loading at ${startSec.toFixed(1)}s`, videoId);
    try {
      await this.clearExclusiveSessionAsync();
      this.checkCurrent(generation);

      if (!youtubeOnly) {
        const local = await resolveLocalDownload(videoId).catch(() => null);
        this.checkCurrent(generation);
        if (local) {
          try {
            return await this.playLocal(videoId, local, meta, startSec, autoplay, generation, started);
          } catch (error) {
            if (error instanceof SupersededError) throw error;
            this.checkCurrent(generation); // GRIFFIN
            this.clearLocalAudio();
            if (videoId.startsWith('disk:')) {
              throw new UnplayableError(`Couldn’t play downloaded file (${describe(error)})`);
            }
            trackLog.w(`local file playback failed (${describe(error)}); falling back to stream`, videoId);
          }
        } else if (videoId.startsWith('disk:')) {
          throw new UnplayableError('Downloaded file is missing from Music/BitChord/songs');
        }
      }

      // Tear down any previous native local file before re-attaching Shaka MSE to this.audio.
      this.clearLocalAudio();
      const player = await this.ensurePlayer();
      // An addon row the listener picked: its own stream, nothing else to fall back to.
      if (isAddonKey(videoId)) {
        const resolved = await timed('addon stream', videoId, () => streamForKey(videoId));
        this.checkCurrent(generation);
        if (!resolved) throw new UnplayableError('The addon has no stream for this track');
        return await this.startAddonStream(player, videoId, resolved, meta, startSec, autoplay, generation);
      }
      // A YouTube Music track: its addon copy is looked for from the start
      // (SourceResolver). A track put back on YouTube's own copy isn't.
      const lookup = meta && config.desktop && !youtubeOnly && !isVideo && !isPinned(videoId) ? this.lookUp(videoId, meta) : null;
      const exclusiveRequested = allowExclusive && (await isExclusiveAudioRequested());
      this.checkCurrent(generation);
      const direct = useAddons.getState().directSourceStream && !inParty;
      let addonFailed = false;
      const late = () => Promise.race([lookup?.promise ?? null, sleep(LOOKUP_TIMEOUT_MS).then(() => null)]);
      // The app's first song starts on YouTube at once; its lossless copy blends in when it is found (secondLook).
      // GRIFFIN: not when the copy is there already, nor for AutoMix's preload, which nobody is waiting to hear.
      const fastColdStart = coldStartPending && !!lookup && !!meta && !lookup.settled && !preferAddonWaitMs;
      if (fastColdStart) {
        trackLog.d('cold start: on YouTube first, still looking for a better copy', videoId);
        insteadOfYouTube = async () => {
          const resolved = direct ? await late() : lookup.value;
          this.checkCurrent(generation);
          return resolved && this.playAddon(player, videoId, resolved, meta, startSec, autoplay, generation, started);
        };
      }
      const waitMs = exclusiveRequested ? 0 : (preferAddonWaitMs ?? (direct ? LOOKUP_TIMEOUT_MS : 0)); // GRIFFIN: the caller's limit first
      if (lookup && meta && !fastColdStart && (direct || waitMs > 0)) {
        if (exclusiveRequested) {
          // Bit-Perfect mode: play immediately as usual until lossless finishes resolving & buffering,
          // unless the addon copy already answered instantaneously.
          if (lookup.settled && lookup.value) {
            const fromAddon = await this.playAddon(player, videoId, lookup.value, meta, startSec, autoplay, generation, started);
            if (fromAddon) return fromAddon;
            addonFailed = true;
          }
        } else {
          // Direct Source Stream, or AutoMix's preload: the addons are waited for, and YouTube is the fallback.
          const resolved = await Promise.race([lookup.promise, sleep(waitMs).then(() => null)]);
          this.checkCurrent(generation);
          if (resolved) {
            const fromAddon = await this.playAddon(player, videoId, resolved, meta, startSec, autoplay, generation, started);
            if (fromAddon) return fromAddon;
            addonFailed = true;
          } else if (!lookup.settled) {
            trackLog.w(`no addon answered within ${waitMs / 1000}s; starting on YouTube, still looking`, videoId);
          }
        }
      }
      this.proxyMedia = false;
      this.addonPlaying = null;
      // GRIFFIN: asked for on every load: a refused session may have been replaced since (renewAnonymousSession).
      const anonymous = async () => (this.yt = this.yt ? await getInnertube() : await timed('InnerTube session', videoId, getInnertube));
      void botguard.init().catch((error: unknown) => trackLog.w(`BotGuard init failed (${describe(error)})`, videoId));

      const skip = new Set<PlayerClientName>();
      let lastError: unknown = null;
      let yt: Innertube;
      let signed = false;
      // YouTube Premium audio: only a signed-in session is offered itag 774
      // (~256 kbps Opus), so ask as the signed-in user first. If that route
      // can't play the track, the anonymous one still can.
      let premiumRoute = premiumRouteActive();
      if (premiumRoute) {
        trackLog.i('YouTube Premium audio: asking signed in', videoId);
        void anonymous().catch(() => {}); // not waited for: only in case that route fails
        yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
        signed = true;
      } else yt = await anonymous();
      const leavePremiumRoute = async (why: string) => {
        trackLog.w(`YouTube Premium route failed (${why}); asking anonymously`, videoId);
        premiumRoute = false;
        yt = await anonymous();
        this.checkCurrent(generation); // GRIFFIN
        signed = false;
        skip.clear();
      };
      for (let attempt = 0; attempt < CLIENT_ATTEMPTS; attempt++) {
        let resolved: ResolvedPlayer;
        try {
          resolved = await timed('player request', videoId, () => resolvePlayer(yt, videoId, skip, signed));
        } catch (error) {
          this.checkCurrent(generation); // GRIFFIN
          if (premiumRoute) {
            await leavePremiumRoute(describe(error));
            attempt = -1;
            continue;
          }
          // An age gate is a verdict on the visitor, not the track: ask again
          // as the signed-in user, through the extension (prompt §5.3).
          if (!(error instanceof UnplayableError && error.ageGated) || signed || !ytAuthSnapshot().signedIn) throw error;
          trackLog.i('age-restricted; asking again signed in', videoId);
          yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
          signed = true;
          skip.clear();
          attempt = -1;
          continue;
        }
        this.checkCurrent(generation);
        // Direct Source Stream off: whichever answered first plays. An addon
        // that already has the track beats YouTube to the first note, but not to the app's very first.
        if (lookup && meta && !direct && !fastColdStart && !addonFailed && lookup.value) {
          const fromAddon = await this.playAddon(player, videoId, lookup.value, meta, startSec, autoplay, generation, started);
          if (fromAddon) return fromAddon;
          addonFailed = true;
        }
        try {
          const track = await this.startStream(player, resolved, startSec, autoplay, generation);
          coldStartPending = false;
          trackLog.i(
            `playing via ${track.client}, ${track.format}, first audio after ${Math.round(performance.now() - started)}ms`,
            videoId,
          );
          if (meta && config.desktop && !isVideo) {
            this.onYouTube = { videoId, meta, kbps: track.stream.bitrateKbps };
            // Started on less than an addon may have: the second look, with the lookup still running handed over.
            if (lookup && !addonFailed) {
              if (prefetch) {
                this.deferredSecondLook = {
                  videoId,
                  meta,
                  kbps: track.stream.bitrateKbps,
                  inFlight: lookup.promise,
                };
              } else {
                void this.secondLook(videoId, meta, track.stream.bitrateKbps, lookup.promise, false);
              }
            }
          }
          return track;
        } catch (error) {
          if (error instanceof SupersededError) throw error;
          this.checkCurrent(generation); // GRIFFIN
          lastError = error;
          // GRIFFIN: the anonymous session is what is refused, not the client: the same one again, on a new session.
          if (!resolved.signed && hasDirectAudio(resolved.info) && isDirectRefusal(error)) {
            const fresh = await renewAnonymousSession(resolved.yt);
            this.checkCurrent(generation);
            if (fresh) {
              yt = this.yt = fresh;
              attempt--;
              continue;
            }
          }
          skip.add(resolved.client);
          excludeClient(videoId, resolved.client, `streaming failed: ${describe(error)}`, resolved.signed);
          if (premiumRoute && attempt === CLIENT_ATTEMPTS - 1) {
            await leavePremiumRoute(describe(error));
            attempt = -1;
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error('No YouTube client could stream this track');
    } catch (error) {
      if (!(error instanceof SupersededError)) {
        const track = generation === this.generation ? await insteadOfYouTube?.() : null;
        if (track) return track;
        trackLog.e(`load failed: ${describe(error)}`, videoId);
      }
      throw error;
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  /**
   * GRIFFIN: also asked of every failed load, before it is held against its source: a stop or another
   * load ends one with the player's own error (LOAD_INTERRUPTED), or none until its timeout.
   */
  private checkCurrent(generation: number) {
    if (generation !== this.generation) throw new SupersededError('Replaced by a newer load');
  }

  /** Starts the track's addon lookup. It runs to an answer, whether or not playback waits for it. */
  private lookUp(videoId: string, meta: TrackMeta): Lookup {
    const abort = new AbortController();
    this.trackAbort = abort;
    const lookup: Lookup = { promise: Promise.resolve(null), settled: false, value: null };
    lookup.promise = addonStreamFor(targetOf(meta, videoId), abort.signal)
      .catch((error: unknown) => {
        trackLog.w(`addon lookup failed: ${describe(error)}`);
        return null;
      })
      .then((value) => {
        lookup.settled = true;
        lookup.value = abort.signal.aborted ? null : value;
        return lookup.value;
      });
    return lookup;
  }

  /** Ends whatever the last track was still looking for. */
  private abandonTrack() {
    this.trackAbort?.abort();
    this.trackAbort = null;
    this.exclusiveFetchAbort?.abort();
    this.exclusiveFetchAbort = null;
    this.deferredSecondLook = null;
    this.reverting = false; // GRIFFIN
    if (this.onYouTube) endUpgrade(this.onYouTube.videoId);
    this.onYouTube = null;
  }

  /** Starts any deferred mid-song addon upgrade check once a prefetched track starts playing in front. */
  promotePrefetched(): void {
    const pending = this.deferredSecondLook;
    if (!pending) return;
    this.deferredSecondLook = null;
    if (this.onYouTube?.videoId !== pending.videoId) return;
    void this.secondLook(pending.videoId, pending.meta, pending.kbps, pending.inFlight, false);
  }

  /**
   * The addon's copy, played; fails over across verified CDN mirrors and remaining un-failed
   * lossless sources (Muzo -> Tidal -> Qobuz -> ...) before falling back to YouTube.
   */
  private async playAddon(
    player: shaka.Player,
    videoId: string,
    resolved: ResolvedAddonStream,
    meta: TrackMeta,
    startSec: number,
    autoplay: boolean,
    generation: number,
    started: number,
  ): Promise<LoadedTrack | null> {
    const target = targetOf(meta, videoId);
    let candidate: ResolvedAddonStream | null = resolved;
    const maxFailovers = 5;
    for (let attempt = 0; attempt < maxFailovers && candidate; attempt++) {
      const urlsToTry = [candidate.url, ...(candidate.mirrors ?? [])];
      let lastErr: unknown = null;
      for (const candidateUrl of urlsToTry) {
        try {
          const track = await this.startAddonStream(
            player,
            videoId,
            candidateUrl === candidate.url ? candidate : { ...candidate, url: candidateUrl },
            meta,
            startSec,
            autoplay,
            generation,
          );
          clearLosslessMiss(videoId);
          coldStartPending = false;
          trackLog.i(`playing from ${track.client}, ${track.format}, first audio after ${Math.round(performance.now() - started)}ms`, videoId);
          return track;
        } catch (error) {
          if (error instanceof SupersededError) throw error;
          this.checkCurrent(generation); // GRIFFIN
          lastErr = error;
        }
      }
      trackLog.w(`${candidate.sourceName} wouldn't play (${describe(lastErr)}); trying next lossless source`, videoId);
      noteSessionSourceFailed(target, candidate.configId);
      noteLosslessMiss(videoId, { kind: 'source_error', sourceName: candidate.sourceName });
      if (this.trackAbort?.signal.aborted || generation !== this.generation) return null;
      candidate = await addonStreamFor(target, this.trackAbort?.signal).catch(() => null);
      this.checkCurrent(generation);
    }
    trackLog.w(`all lossless sources failed for '${meta.title}'; playing from YouTube`, videoId);
    refuseUpgrades(videoId);
    return null;
  }

  /**
   * The second look (QualityUpgrade): a track playing YouTube's own copy is
   * looked for again, and an addon's copy swapped in mid-song when it is the
   * same recording (runtime within the length tolerance of what's playing)
   * and clearly better (worthSwapping). A lossy first upgrade gets one more
   * pass for lossless, with itself as the floor. Each swap is a short break
   * in the audio, so every doubt is a no.
   *
   * [inFlight] is the lookup that lost the race: what it returns is what would
   * have played had it been quicker, so it is waited on rather than repeated.
   *
   * @returns whether a better copy was swapped in; GRIFFIN: 'deferred' when one was found that waits for AutoMix's blend.
   */
  private async secondLook(
    videoId: string,
    meta: TrackMeta,
    playingKbps: number | null,
    inFlight: Promise<ResolvedAddonStream | null> | null,
    byHand: boolean,
  ): Promise<boolean | 'deferred'> {
    if (!byHand && upgradesRefused(videoId)) return false;
    // GRIFFIN: unnamed artist guard — keep YouTube original
    if (!isUpgradeAllowedForArtist(meta.artist)) return false;
    // GRIFFIN: 15-minute (900s) automatic lossless substitution cutoff
    if (!byHand && exceedsSubstituteDurationLimit(meta.durationSec)) {
      noteLosslessMiss(videoId, { kind: 'duration_too_long', durationSec: meta.durationSec });
      return false;
    }
    // GRIFFIN: whose look this is, settled before anything is waited for: another song may load meanwhile.
    const abort = (this.trackAbort ??= new AbortController());
    let generation = this.generation;
    // GRIFFIN: include built-in Tidal/Qobuz providers in secondLook active guard
    await Promise.all([ensureAddonsLoaded(), ensureLosslessLoaded()]);
    if (abort.signal.aborted || generation !== this.generation) return false;
    if (!useAddons.getState().playFromAddons || (!activeAddons().length && !hasActiveLosslessProviders())) return false;
    beginUpgrade(videoId);
    // GRIFFIN: over as soon as the track is abandoned; from then on the same song's next look may be under way.
    const abandoned = () => endUpgrade(videoId);
    abort.signal.addEventListener('abort', abandoned, { once: true });
    let floor: { kbps: number | null; servedBy: string | null } = { kbps: playingKbps, servedBy: null };
    let swapped = false;
    try {
      for (let pass = 0; pass < 2; pass++) {
        const found = await this.findBetter(videoId, meta, floor, pass === 0 ? inFlight : null, abort.signal, byHand);
        if (!found || abort.signal.aborted || generation !== this.generation) return swapped;
        const result = await this.swapIn(videoId, meta, found);
        if (result === 'deferred') return swapped || 'deferred';
        if (result === 'stopped') return swapped;
        swapped = true;
        if (result === 'merged' || isLossless(found.format) === true) return true;
        generation = this.generation;
        floor = { kbps: found.format.kbps, servedBy: found.configId };
      }
      return swapped;
    } catch (error) {
      trackLog.w(`second look failed: ${describe(error)}`, videoId);
      return swapped;
    } finally {
      abort.signal.removeEventListener('abort', abandoned);
      if (this.trackAbort === abort) endUpgrade(videoId);
    }
  }

  /** A copy that clears the bar against what's playing, or null (QualityUpgrade.lookAgain). */
  private async findBetter(
    videoId: string,
    meta: TrackMeta,
    floor: { kbps: number | null; servedBy: string | null },
    inFlight: Promise<ResolvedAddonStream | null> | null,
    signal: AbortSignal,
    byHand = false,
  ): Promise<ResolvedAddonStream | null> {
    const dur = this.durationSec();
    const playingSec = dur > 0 ? Math.round(dur) : null;
    const durationSec = targetDuration(meta.durationSec, playingSec);
    if (!byHand && exceedsSubstituteDurationLimit(durationSec)) {
      noteLosslessMiss(videoId, { kind: 'duration_too_long', durationSec });
      return null;
    }
    const slack = lengthSlackSec();
    const refusal = (candidate: ResolvedAddonStream): string | null => {
      if (!sameRecording(candidate.durationSec, durationSec, slack)) {
        if (candidate.durationSec != null && durationSec != null) {
          noteLosslessMiss(videoId, {
            kind: 'duration_mismatch',
            sourceName: candidate.sourceName,
            actualSec: candidate.durationSec,
            expectedSec: durationSec,
          });
        }
        return `runs ${candidate.durationSec ?? '?'}s against ${durationSec ?? '?'}s playing, outside ±${slack}s`;
      }
      if (!worthSwapping(candidate.format, floor.kbps)) return `isn't enough better than ${floor.kbps ?? '?'} kbps`;
      return null;
    };
    let exclude = floor.servedBy;
    if (inFlight) {
      const late = await inFlight;
      if (signal.aborted) return null;
      // It ran to an answer with no time limit: nothing there means nothing to find.
      if (!late) return null;
      const why = refusal(late);
      if (!why) return late;
      trackLog.d(`${late.sourceName}'s ${summary(late.format)} ${why}; asking the others`, videoId);
      exclude = late.configId;
    }
    const fresh = await addonStreamFor({ ...targetOf(meta, videoId), durationSec }, signal, {
      exclude,
      allowLongTrack: byHand,
    });
    if (signal.aborted) return null;
    if (!fresh) {
      trackLog.d(`no better copy of '${meta.title}' on the addons`, videoId);
      return null;
    }
    const why = refusal(fresh);
    if (why) {
      trackLog.d(`${fresh.sourceName}'s ${summary(fresh.format)} ${why}; keeping what's playing`, videoId);
      return null;
    }
    return fresh;
  }

  /** Loads an already-resolved addon stream onto this engine's deck at [startSec]. */
  async loadAddonStream(
    videoId: string,
    stream: ResolvedAddonStream,
    meta: TrackMeta | null,
    startSec: number,
    autoplay: boolean,
    allowExclusive = true,
  ): Promise<LoadedTrack> {
    const generation = ++this.generation;
    this.loading = true;
    this.allowExclusive = allowExclusive;
    this.abandonTrack();
    try {
      return await this.startAddonStream(await this.ensurePlayer(), videoId, stream, meta, startSec, autoplay, generation);
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  /** Pre-buffers lossless addon audio while current playback continues, then smoothly transitions into WASAPI Exclusive. */
  private async smoothSwapToExclusive(
    key: string,
    meta: TrackMeta | null,
    stream: ResolvedAddonStream,
    baseGeneration: number,
  ): Promise<boolean> {
    const fetchAbort = new AbortController();
    this.exclusiveFetchAbort = fetchAbort;
    try {
      const payload = await prepareExclusiveAddonPayload(stream, fetchAbort.signal);
      if (this.exclusiveFetchAbort === fetchAbort) this.exclusiveFetchAbort = null;
      if (this.generation !== baseGeneration) return true;
      // GRIFFIN: the song's end came while this was fetched, and the next one is blending in: it is too late for this one.
      if (this.swapBlocked(key)) return true;

      const wasPlaying = !this.isPaused();
      this.audio.pause();
      const handoffAt = this.currentTimeSec();
      await this.player?.unload();
      this.proxyMedia = false;

      const exclusive = await openExclusivePreparedPayload(
        payload,
        handoffAt,
        wasPlaying,
        () => this.generation === baseGeneration && !this.swapBlocked(key),
      );
      // GRIFFIN: nor is this song resumed once another one is picked, which loads here next.
      if (this.generation !== baseGeneration || this.swapBlocked(key) === 'cancelled') {
        if (exclusive?.ok) void releaseExclusiveSession();
        return true;
      }
      if (!exclusive?.ok) {
        // YouTube's copy is already unloaded: carry on from the same spot on it rather than fall silent.
        trackLog.w(`WASAPI Exclusive transition skipped (${describeExclusiveFailure(exclusive)}); back on shared audio`, key);
        this.resumeOnYouTube(key, meta, handoffAt, wasPlaying);
        return true;
      }

      this.adapter?.dispose();
      this.adapter = null;
      this.current = null;
      this.direct = null;
      this.onYouTube = null;
      this.addonPlaying = { key, configId: stream.configId, trackId: stream.trackId, sourceName: stream.sourceName, meta, retried: false };

      const nativeState = exclusive.state;
      const durationSec = meta?.durationSec ?? stream.durationSec ?? Math.round(nativeState.durationSec || 0);
      this.exclusiveSession = {
        durationSec: nativeState.durationSec || durationSec,
        currentTimeSec: handoffAt,
        syncedAtMs: performance.now(),
        paused: !wasPlaying,
        clockFlowing: nativeState.clockFlowing ?? true,
        hasFlowSignal: typeof nativeState.clockFlowing === 'boolean',
        sampleRateHz: nativeState.sourceSampleRateHz || stream.format.sampleRateHz || 44100,
        bitDepth: nativeState.sourceBitDepth || stream.format.bitDepth || 16,
        channels: nativeState.sourceChannels || 2,
      };
      setActiveExclusivePlayhead(() => (this.exclusiveSession ? this.currentTimeSec() : null));

      const { format } = stream;
      trackLog.i(`transitioned smoothly to ${stream.sourceName} ${summary(format)} (WASAPI Exclusive) at ${handoffAt.toFixed(1)}s`, key);
      this.onRecovered({
        videoId: key,
        title: meta?.title ?? '',
        author: meta?.artist ?? '',
        durationSec,
        thumbnails: meta?.artworkUrl ? [{ url: meta.artworkUrl, width: 0, height: 0 }] : [],
        client: stream.sourceName,
        addon: { configId: stream.configId, name: stream.sourceName, trackId: stream.trackId },
        format: summary(format),
        stream: {
          codec: format.codec?.toUpperCase() ?? null,
          itag: null,
          bitrateKbps: format.kbps,
          sampleRateHz: this.exclusiveSession.sampleRateHz,
          channels: this.exclusiveSession.channels,
          bitDepth: this.exclusiveSession.bitDepth,
          mode: 'addon',
        },
        loudnessDb: null,
      });
      return true;
    } catch (error) {
      if (this.exclusiveFetchAbort === fetchAbort) this.exclusiveFetchAbort = null;
      if (error instanceof DOMException && error.name === 'AbortError') return true;
      trackLog.w(`WASAPI Exclusive preload failed (${describe(error)})`, key);
      return false;
    }
  }

  /** Merges or cuts over to [stream] where the track is. Back to YouTube, for good this launch, if it won't play. */
  private async swapIn(
    videoId: string,
    meta: TrackMeta,
    stream: ResolvedAddonStream,
    retriesLeft = MERGE_RETRIES,
  ): Promise<'swapped' | 'merged' | 'deferred' | 'stopped'> {
    // GRIFFIN: a stop or another load meanwhile ends the upgrade, with nothing noted or started.
    const before = this.generation;
    let outcome: SourceMergeResult = this.swapBlocked(videoId) ?? 'cutover';
    if (outcome === 'cutover') {
      const preferExclusiveCutover =
        this.allowExclusive && isEligibleAddonStreamForExclusive(stream) && (await isExclusiveAudioRequested());
      if (preferExclusiveCutover) {
        const transitioned = await this.smoothSwapToExclusive(videoId, meta, stream, before);
        if (transitioned) return this.exclusiveSession ? 'merged' : 'stopped';
      }
      if (before !== this.generation) return 'stopped';
      if (this.onMergeSource) outcome = await this.onMergeSource(videoId, meta, stream);
    }
    if (outcome === 'merged') {
      this.onYouTube = null;
      clearLosslessMiss(videoId); // GRIFFIN: a source tried before this one may have left a note
      return 'merged';
    }
    if (before !== this.generation) return 'stopped';
    if (outcome === 'busy' || outcome === 'slow' || outcome === 'cancelled') {
      const left = retriesLeft - (outcome === 'slow' ? SLOW_MERGE_COST : 1);
      if (left < 0) return 'stopped';
      await sleep(MERGE_RETRY_MS, this.trackAbort?.signal);
      if (before !== this.generation || this.onYouTube?.videoId !== videoId) return 'stopped';
      return this.swapIn(videoId, meta, stream, left);
    }
    // GRIFFIN: a waiting or blending deck is never loaded anew under AutoMix; promotePrefetched picks this up after.
    if (outcome === 'deferred') {
      if (this.onYouTube?.videoId !== videoId) return 'stopped';
      this.deferredSecondLook = { videoId, meta, kbps: this.onYouTube.kbps, inFlight: Promise.resolve(stream) };
      return 'deferred';
    }
    if (outcome === 'failed') {
      // GRIFFIN: the source's other addresses first, as playAddon does.
      const [mirror, ...mirrors] = stream.mirrors ?? [];
      if (mirror) return this.swapIn(videoId, meta, { ...stream, url: mirror, mirrors }, retriesLeft);
      noteSessionSourceFailed(targetOf(meta, videoId), stream.configId);
      noteLosslessMiss(videoId, { kind: 'source_error', sourceName: stream.sourceName });
      const fallback = await addonStreamFor(targetOf(meta, videoId), this.trackAbort?.signal).catch(() => null);
      if (before !== this.generation) return 'stopped';
      if (fallback) return this.swapIn(videoId, meta, fallback, retriesLeft);
      refuseUpgrades(videoId);
      return 'stopped';
    }
    // 'cutover': on this deck.

    const at = this.currentTimeSec();
    const wasPlaying = !this.isPaused();
    const generation = ++this.generation;
    this.loading = true;
    trackLog.i(`upgrading to ${summary(stream.format)} from ${stream.sourceName} at ${at.toFixed(1)}s`, videoId);
    try {
      const urlsToTry = [stream.url, ...(stream.mirrors ?? [])];
      let lastErr: unknown = null;
      for (const candidateUrl of urlsToTry) {
        try {
          const track = await this.startAddonStream(
            await this.ensurePlayer(),
            videoId,
            candidateUrl === stream.url ? stream : { ...stream, url: candidateUrl },
            meta,
            at,
            wasPlaying,
            generation,
          );
          clearLosslessMiss(videoId);
          this.onRecovered(track);
          return 'swapped';
        } catch (err) {
          if (err instanceof SupersededError) return 'stopped';
          lastErr = err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error('upgrade stream failed');
    } catch (error) {
      // GRIFFIN: a load that was stopped fails with the player's own error: not this source's fault, and nothing to resume.
      if (error instanceof SupersededError || generation !== this.generation) return 'stopped';
      trackLog.w(`the upgrade to ${stream.sourceName} wouldn't play (${describe(error)}); checking next lossless source`, videoId);
      noteSessionSourceFailed(targetOf(meta, videoId), stream.configId);
      noteLosslessMiss(videoId, { kind: 'source_error', sourceName: stream.sourceName });
      const next = await addonStreamFor(targetOf(meta, videoId), this.trackAbort?.signal).catch(() => null);
      if (next && generation === this.generation) {
        try {
          const track = await this.startAddonStream(await this.ensurePlayer(), videoId, next, meta, at, wasPlaying, generation);
          clearLosslessMiss(videoId);
          this.onRecovered(track);
          return 'swapped';
        } catch (fallbackErr) {
          if (fallbackErr instanceof SupersededError || generation !== this.generation) return 'stopped';
          noteSessionSourceFailed(targetOf(meta, videoId), next.configId);
          noteLosslessMiss(videoId, { kind: 'source_error', sourceName: next.sourceName });
        }
      }
      if (generation !== this.generation) return 'stopped';
      refuseUpgrades(videoId);
      this.resumeOnYouTube(videoId, meta, at, wasPlaying);
      return 'stopped';
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  /** The same track from YouTube's own copy, where it was. */
  private resumeOnYouTube(videoId: string, meta: TrackMeta | null, at: number, wasPlaying: boolean) {
    this.reload(videoId, { startSec: at, autoplay: wasPlaying, meta, youtubeOnly: true, allowExclusive: this.allowExclusive });
  }

  /**
   * GRIFFIN: loads the playing track again. A failure needn't be a SupersededError when another
   * load, or a stop, came meanwhile: the generation tells whose engine this is by then.
   */
  private reload(videoId: string, options: LoadOptions, then: (track: LoadedTrack) => void = () => {}) {
    const loaded = this.load(videoId, options);
    const generation = this.generation;
    loaded
      .then((track) => {
        if (generation !== this.generation) return;
        this.onRecovered(track);
        then(track);
      })
      .catch((failure: unknown) => {
        if (generation !== this.generation || failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(videoId, describe(failure), failure instanceof UnplayableError);
      });
  }

  /**
   * "Upgrade quality" (PlaybackService.upgradeQualityNow): the playing track,
   * on YouTube's own copy, looked for again now. Clears a revert and a broken
   * upgrade, and asks the addons afresh rather than replaying cached answers.
   *
   * @returns whether a better copy was swapped in; null when there's nothing to look for;
   *   GRIFFIN: 'deferred' when it is swapped in once AutoMix's blend is over.
   */
  async upgradeNow(): Promise<boolean | 'deferred' | null> {
    const on = this.onYouTube;
    if (!on || this.loading || useUpgrades.getState().upgrading.includes(on.videoId)) return null;
    unpin(on.videoId);
    allowUpgrades(on.videoId);
    clearSessionFailuresForTrack(targetOf(on.meta, on.videoId));
    clearLosslessMiss(on.videoId);
    clearAddonLookups();
    trackLog.i('upgrade asked for by hand', on.videoId);
    const swapped = await this.secondLook(on.videoId, on.meta, on.kbps, null, true);
    if (!swapped) noteNothingBetter(on.videoId);
    return swapped;
  }

  /**
   * "Revert to original": the playing substitute back to YouTube's own
   * upload, where it is, and kept there (no lookup or second look) until the
   * listener asks for an upgrade.
   */
  revertToOriginal(): boolean {
    const playing = this.addonPlaying;
    if (!playing || isAddonKey(playing.key) || this.loading || this.reverting) return false;
    pin(playing.key);
    trackLog.i('reverted to the original by hand', playing.key);
    const cut = () => {
      // GRIFFIN: a blend under way ends first; a deck that another song is picked for, or has taken over from, is left alone.
      const blocked = this.swapBlocked(playing.key);
      if (blocked === 'busy' || blocked === 'deferred') this.endBlend();
      if (this.swapBlocked(playing.key)) return;
      this.resumeOnYouTube(playing.key, playing.meta, this.currentTimeSec(), !this.isPaused());
    };
    if (!this.onRevertSource || this.isExclusiveActive()) {
      cut();
      return true;
    }
    const turn = (this.reverting = {});
    const { generation } = this;
    void this.onRevertSource(playing.key, playing.meta)
      .catch(() => 'failed' as const)
      .then((result) => {
        if (this.reverting === turn) this.reverting = false;
        // Anything short of a blend still reverts. GRIFFIN: unless this deck was stopped or given another song meanwhile.
        if (result !== 'merged' && generation === this.generation) cut();
      });
    return true;
  }

  /**
   * An addon's stream through Shaka: a DASH or HLS manifest, or a plain file
   * (src= on the element). Every request goes through bitchord-media:// on
   * the desktop app. Refused when it's far shorter than the recording: an
   * addon's 30-second preview under a full-length row.
   */
  private async startAddonStream(
    player: shaka.Player,
    key: string,
    resolved: ResolvedAddonStream,
    meta: TrackMeta | null,
    startSec: number,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    await this.clearExclusiveSessionAsync();
    this.checkCurrent(generation);
    await player.unload();
    this.adapter?.dispose();
    this.adapter = null;
    this.current = null;
    this.direct = null;
    // The SABR adapter's dispose() unregisters Shaka's http(s) schemes; the addon's go through ours too.
    for (const scheme of ['http', 'https', MEDIA_SCHEME]) {
      shaka.net.NetworkingEngine.registerScheme(scheme, shaka.net.HttpFetchPlugin.parse, shaka.net.NetworkingEngine.PluginPriority.FALLBACK);
    }
    // GRIFFIN: ensure Shaka's data: URI plugin is registered for built-in Tidal inline Base64 DASH manifests
    if (shaka.net.DataUriPlugin?.parse) {
      shaka.net.NetworkingEngine.registerScheme('data', shaka.net.DataUriPlugin.parse, shaka.net.NetworkingEngine.PluginPriority.FALLBACK);
    }
    this.proxyMedia = true;
    this.onYouTube = null;
    this.addonPlaying = {
      key,
      configId: resolved.configId,
      trackId: resolved.trackId,
      sourceName: resolved.sourceName,
      meta,
      retried: this.addonPlaying?.key === key && this.addonPlaying.configId === resolved.configId ? this.addonPlaying.retried : false,
    };
    // Keep preloaded/paused decks muted during MSE/Shaka attach & seek so buffer init cannot click on startup.
    this.audio.muted = !autoplay;

    // Go directly into Bit-Perfect exclusive hardware output (URL or assembled DASH/HLS) when enabled,
    // bypassing intermediate shared Shaka Hi-Res loading/crossfades.
    const wantExclusive = this.allowExclusive && isEligibleAddonStreamForExclusive(resolved) && (await isExclusiveAudioRequested());
    if (wantExclusive) {
      this.checkCurrent(generation);
      const fetchAbort = new AbortController();
      this.exclusiveFetchAbort = fetchAbort;
      try {
        const exclusive = await startExclusiveForAddon(
          resolved,
          startSec,
          autoplay,
          () => this.generation === generation,
          fetchAbort.signal,
        );
        if (this.exclusiveFetchAbort === fetchAbort) this.exclusiveFetchAbort = null;
        if (this.generation !== generation) {
          if (exclusive?.ok) void releaseExclusiveSession();
          throw new SupersededError('Replaced by a newer load');
        }
        if (exclusive?.ok) {
          this.proxyMedia = false;
          const nativeState = exclusive.state;
          const durationSec = meta?.durationSec ?? resolved.durationSec ?? Math.round(nativeState.durationSec || 0);
          this.exclusiveSession = {
            durationSec: nativeState.durationSec || durationSec,
            currentTimeSec: startSec,
            syncedAtMs: performance.now(),
            paused: !autoplay,
            clockFlowing: nativeState.clockFlowing ?? true,
            hasFlowSignal: typeof nativeState.clockFlowing === 'boolean',
            sampleRateHz: nativeState.sourceSampleRateHz || resolved.format.sampleRateHz || 44100,
            bitDepth: nativeState.sourceBitDepth || resolved.format.bitDepth || 16,
            channels: nativeState.sourceChannels || 2,
          };
          setActiveExclusivePlayhead(() => (this.exclusiveSession ? this.currentTimeSec() : null));
          const { format } = resolved;
          return {
            videoId: key,
            title: meta?.title ?? '',
            author: meta?.artist ?? '',
            durationSec,
            thumbnails: meta?.artworkUrl ? [{ url: meta.artworkUrl, width: 0, height: 0 }] : [],
            client: resolved.sourceName,
            addon: { configId: resolved.configId, name: resolved.sourceName, trackId: resolved.trackId },
            format: summary(format),
            stream: {
              codec: format.codec?.toUpperCase() ?? null,
              itag: null,
              bitrateKbps: format.kbps,
              sampleRateHz: this.exclusiveSession.sampleRateHz,
              channels: this.exclusiveSession.channels,
              bitDepth: this.exclusiveSession.bitDepth,
              mode: 'addon',
            },
            loudnessDb: null,
          };
        }
        if (exclusive?.error) {
          // GRIFFIN: avoid logging arbitrary native/host error strings in playback logs (A2).
          trackLog.w('WASAPI Exclusive skipped; falling back to shared audio', key);
        }
      } catch (err) {
        if (err instanceof SupersededError) throw err;
        this.checkCurrent(generation); // GRIFFIN
        trackLog.w(`WASAPI Exclusive preload failed (${describe(err)}); falling back to Shaka`, key);
      }
    }

    // Keep preloaded/paused decks muted during MSE/Shaka attach & seek so buffer init cannot click on startup.
    // Unmuted again once it's loaded (and paused): AutoMix and the crossfades play a preloaded deck themselves.
    this.audio.muted = !autoplay;
    try {
      await timed(`${resolved.sourceName} load`, key, () =>
        player.load(proxied(resolved.url), startSec, mimeTypeFor(resolved.transport, resolved.format.codec)),
      );
    } finally {
      this.audio.muted = false;
    }
    this.checkCurrent(generation);

    const length = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : player.seekRange().end;
    const expected = meta?.durationSec ?? resolved.durationSec;
    if (expected && length > 0 && length < expected - lengthSlackSec()) {
      await player.unload();
      throw new Error(`the stream is ${Math.round(length)}s, too short for a ${expected}s recording (a preview?)`);
    }

    // A manifest offering several renditions: the richest one.
    const variants = player.getVariantTracks();
    const best = [...variants].sort((a, b) => (b.audioBandwidth ?? b.bandwidth) - (a.audioBandwidth ?? a.bandwidth))[0];
    if (best && !best.active) player.selectVariantTrack(best, true);
    const variant = best ?? variants.find((t) => t.active) ?? null;

    this.onAudioSource(key, resolved, length); // GRIFFIN: it is heard before the caller hears of it
    if (autoplay) {
      this.audio.muted = false;
      await this.audio.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap', key);
        } else throw error;
      });
    }
    await this.firstAudio(generation);

    const { format } = resolved;
    return {
      videoId: key,
      title: meta?.title ?? '',
      author: meta?.artist ?? '',
      durationSec: expected ?? Math.round(length),
      thumbnails: meta?.artworkUrl ? [{ url: meta.artworkUrl, width: 0, height: 0 }] : [],
      client: resolved.sourceName,
      addon: { configId: resolved.configId, name: resolved.sourceName, trackId: resolved.trackId },
      format: summary(format),
      stream: {
        codec: addonCodecName(format.codec, variant?.audioCodec ?? null),
        itag: null,
        bitrateKbps: format.kbps ?? (variant ? Math.round((variant.audioBandwidth ?? variant.bandwidth) / 1000) || null : null),
        sampleRateHz: format.sampleRateHz ?? variant?.audioSamplingRate ?? null,
        channels: variant?.channelsCount ?? null,
        bitDepth: format.bitDepth,
        mode: 'addon',
      },
      loudnessDb: null,
    };
  }

  // GRIFFIN: upstream BitChord-PC 7ea85c15 + Griffin sequential failover (P1-1, P2-1)
  /**
   * The addon stream stopped mid-track (an expired URL, a CDN refusing):
   * - First failure refreshes the current stream URL once at `currentTime`.
   * - Second failure records the broken source and tries the next distinct lossless source
   *   before falling back to YouTube (bounded by the number of sources).
   * - Any recovery superseded by a user skip/newer load exits silently without touching the new track
   *   or recording healthy sources as failed.
   */
  private recoverAddon(error: shaka.util.Error) {
    const playing = this.addonPlaying;
    if (!playing || this.loading || error.severity !== shaka.util.Error.Severity.CRITICAL) return;
    trackLog.w(`addon stream failed: ${describe(error)}`, playing.key);
    const resumeAt = this.audio.currentTime;
    const wasPlaying = !this.audio.paused;
    const picked = isAddonKey(playing.key);

    const recordFailure = (configId = playing.configId, sourceName = playing.sourceName) => {
      noteSessionSourceFailed(playing.meta ? targetOf(playing.meta, playing.key) : { videoId: playing.key }, configId);
      noteLosslessMiss(playing.key, { kind: 'source_error', sourceName });
    };

    const fallbackToYouTube = (expectedGeneration: number) => {
      if (expectedGeneration !== this.generation) return;
      refuseUpgrades(playing.key);
      const loadPromise = this.load(playing.key, {
        startSec: resumeAt,
        autoplay: wasPlaying,
        meta: playing.meta,
        youtubeOnly: true,
        allowExclusive: this.allowExclusive,
      });
      const fallbackGeneration = this.generation;
      loadPromise
        .then((track) => {
          if (fallbackGeneration !== this.generation) return;
          this.onRecovered(track);
        })
        .catch((failure: unknown) => {
          if (fallbackGeneration !== this.generation || failure instanceof SupersededError) return;
          void this.stop();
          this.onFatal(playing.key, describe(failure), failure instanceof UnplayableError);
        });
    };

    if (picked) {
      if (playing.retried) {
        this.addonPlaying = null;
        void this.stop();
        this.onFatal(playing.key, describe(error), false);
        return;
      }
      this.addonPlaying = { ...playing, retried: true };
      const generation = ++this.generation;
      this.loading = true;
      void streamForKey(playing.key, { fresh: true })
        .then(async (resolved) => {
          this.checkCurrent(generation);
          if (!resolved) return null;
          return await this.startAddonStream(
            await this.ensurePlayer(),
            playing.key,
            resolved,
            playing.meta,
            resumeAt,
            wasPlaying,
            generation,
          );
        })
        .then((track) => {
          if (generation !== this.generation) return;
          this.loading = false;
          if (track) {
            this.onRecovered(track);
            return;
          }
          this.addonPlaying = null;
          void this.stop();
          this.onFatal(playing.key, 'The addon has no stream for this track', false);
        })
        .catch((failure: unknown) => {
          // P2-1: superseded recovery must never stop or report fatal on the newly loaded track.
          if (generation !== this.generation) return;
          this.loading = false;
          if (failure instanceof SupersededError) return;
          this.addonPlaying = null;
          void this.stop();
          this.onFatal(playing.key, describe(failure), failure instanceof UnplayableError);
        });
      return;
    }

    if (!playing.meta) {
      this.addonPlaying = null;
      recordFailure();
      fallbackToYouTube(this.generation);
      return;
    }

    const generation = ++this.generation;
    this.loading = true;
    const target = targetOf(playing.meta, playing.key);
    const failedBefore = playing.retried;
    const triedConfigs = new Set<string>();
    if (failedBefore) {
      // P1-1: 2nd failure on this source -> mark it failed and advance to the next distinct lossless source.
      recordFailure(playing.configId, playing.sourceName);
      triedConfigs.add(playing.configId);
      this.addonPlaying = null;
    } else {
      // 1st failure: refresh the active source URL once before excluding it.
      this.addonPlaying = { ...playing, retried: true };
    }

    const MAX_FAILOVER_ATTEMPTS = 6;
    const retry = async (): Promise<LoadedTrack | null> => {
      clearAddonLookups();
      for (let attempt = 0; attempt < MAX_FAILOVER_ATTEMPTS; attempt++) {
        const resolved = await addonStreamFor(target);
        this.checkCurrent(generation);
        if (!resolved || triedConfigs.has(resolved.configId)) return null;
        triedConfigs.add(resolved.configId);
        try {
          const track = await this.startAddonStream(
            await this.ensurePlayer(),
            playing.key,
            resolved,
            playing.meta,
            resumeAt,
            wasPlaying,
            generation,
          );
          this.checkCurrent(generation);
          clearLosslessMiss(playing.key);
          return track;
        } catch (loadErr) {
          // P2-1: verify generation BEFORE recording failure so user skip never blacklists a healthy source.
          if (generation !== this.generation || loadErr instanceof SupersededError) {
            throw new SupersededError('Replaced by a newer load');
          }
          recordFailure(resolved.configId, resolved.sourceName);
          clearAddonLookups();
        }
      }
      return null;
    };

    void retry()
      .then((track) => {
        if (generation !== this.generation) return;
        this.loading = false;
        if (track) {
          this.onRecovered(track);
          return;
        }
        this.addonPlaying = null;
        if (!failedBefore) recordFailure();
        fallbackToYouTube(generation);
      })
      .catch((failure: unknown) => {
        // P2-1: never stop, overwrite, or report fatal when a newer load superseded this recovery.
        if (generation !== this.generation) return;
        this.loading = false;
        if (failure instanceof SupersededError) return;
        this.addonPlaying = null;
        if (!failedBefore) recordFailure();
        trackLog.w(`addon stream retry failed (${describe(failure)}); playing from YouTube`, playing.key);
        fallbackToYouTube(generation);
      });
  }

  private async startStream(
    player: shaka.Player,
    resolved: ResolvedPlayer,
    startSec: number,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    const { videoId, client, info, signed } = resolved;
    await this.clearExclusiveSessionAsync();
    this.checkCurrent(generation);
    clearExclusiveFallbackReason();
    await player.unload();
    this.adapter?.dispose();
    this.adapter = null;
    this.current = { videoId, client, signed };
    this.direct = null;
    this.loadRefused = { error: null, raise: null };
    this.starved = { errors: 0, end: -1 };
    this.proxyMedia = false;
    this.addonPlaying = null;
    // Keep preloaded/paused decks muted during MSE/Shaka attach & seek so buffer init cannot click on startup.
    this.audio.muted = !autoplay;

    const direct = hasDirectAudio(info);
    const manifest = direct ? await this.directManifest(resolved) : await this.sabrManifest(player, resolved);
    this.checkCurrent(generation);
    const mode = direct ? 'direct' : 'SABR';

    await timed(`${client} ${mode} load`, videoId, () =>
      player.load(`data:application/dash+xml;base64,${btoa(manifest)}`, startSec, 'application/dash+xml'),
    );
    this.checkCurrent(generation);
    const selected = this.selectAudio(player);
    const format = `${selected.label} ${mode}`;
    if (direct) this.direct = resolved;

    this.onAudioSource(videoId, null, this.durationSec()); // GRIFFIN: as for an addon's
    if (autoplay) {
      this.audio.muted = false;
      await this.audio.play().catch((error: unknown) => {
        // Autoplay without a gesture is refused; the track is loaded and the
        // play button will start it.
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap', videoId);
        } else throw error;
      });
    }
    await this.firstAudio(generation);
    // GRIFFIN: refused while loading, though some audio came first: nothing would ask for the rest.
    if (this.loadRefused.error) throw this.loadRefused.error;

    const basic = info.basic_info;
    return {
      videoId,
      title: basic.title ?? '',
      author: basic.author ?? '',
      durationSec: basic.duration ?? Math.round(player.seekRange().end),
      thumbnails: [...(basic.thumbnail ?? [])]
        .map((t) => ({ url: t.url, width: t.width, height: t.height }))
        .sort((a, b) => b.width - a.width),
      client,
      addon: null,
      format,
      stream: { ...selected.stats, mode },
      loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
    };
  }

  /**
   * A plain DASH manifest over the response's own audio URLs, which Shaka
   * fetches by byte range. This is how Android plays YouTube: InnerTubeX runs
   * with SABR off and plays the direct URLs a client like VISIONOS returns.
   * YouTube.js deciphers each URL (signature and n parameter) with the player
   * script while rendering the manifest.
   */
  private async directManifest({ videoId, client, info }: ResolvedPlayer): Promise<string> {
    // The SABR adapter's dispose() unregisters Shaka's http(s) schemes
    // outright; put Shaka's own fetch plugin back before a plain load.
    for (const scheme of ['http', 'https']) {
      shaka.net.NetworkingEngine.registerScheme(
        scheme,
        shaka.net.HttpFetchPlugin.parse,
        shaka.net.NetworkingEngine.PluginPriority.FALLBACK,
      );
    }
    // BotGuard clients attach the streaming token to every media URL, as
    // InnerTubeX does on Android (`pot`, bound to the videoId).
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    return info.toDash({
      format_filter: (format) => format.has_video || !format.has_audio,
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return url;
      },
      manifest_options: { include_thumbnails: false },
    });
  }

  /**
   * The playing track's picture, if it's a music video: its video-only
   * renditions from the same response, as a DASH manifest for a second,
   * muted player. Null for a song (YouTube's square art track), for a track
   * that streams over SABR, and while nothing is loaded.
   *
   * [height] keeps only the renditions of that height, which is how a picked
   * quality is held: Shaka would otherwise drop every codec but the preferred
   * one (StreamUtils.chooseCodecsAndFilterManifest), and YouTube's H.264
   * ladder stops at 1080p, so 1440p and 2160p are only reachable with the
   * manifest cut down to them.
   */
  async videoStream(height: number | null = null, maxHeight: number | null = null): Promise<VideoStream | null> {
    const resolved = this.direct;
    if (!resolved) return null;
    const { videoId, client, info } = resolved;
    const pictures = (info.streaming_data?.adaptive_formats ?? []).filter(
      (f) => f.has_video && !f.has_audio && f.width && f.height && (f.url || f.signature_cipher || f.cipher),
    );
    const largest = pictures.sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
    if (!largest || largest.width! / largest.height! < MIN_VIDEO_ASPECT) return null;
    const heights = [...new Set(pictures.map((f) => f.height!))].sort((a, b) => b - a);
    let wanted = height !== null && heights.includes(height) ? height : null;
    if (wanted === null && maxHeight !== null && heights.length > 0) {
      const capped = heights.filter((h) => h <= maxHeight);
      wanted = capped.length > 0 ? capped[0]! : heights[heights.length - 1]!;
    }
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    const manifest = await info.toDash({
      // YouTube.js drops the formats this returns true for.
      format_filter: (format) => !format.has_video || format.has_audio || (wanted !== null && format.height !== wanted),
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return url;
      },
      manifest_options: { include_thumbnails: false },
    });
    return { videoId, manifest, aspect: largest.width! / largest.height!, heights };
  }

  /** The SABR session: googlevideo's adapter in front of Shaka (Kira, googlevideo's example). */
  private async sabrManifest(player: shaka.Player, { videoId, client, info, yt }: ResolvedPlayer): Promise<string> {
    const streaming = info.streaming_data!;
    const sessionClient = yt.session.context.client;
    // Kira and googlevideo's example describe the session's own client here.
    const adapter = new SabrStreamingAdapter({
      playerAdapter: new ShakaPlayerAdapter(),
      clientInfo: {
        osName: sessionClient.osName,
        osVersion: sessionClient.osVersion,
        clientName: parseInt(Constants.CLIENT_NAME_IDS[sessionClient.clientName as keyof typeof Constants.CLIENT_NAME_IDS]),
        clientVersion: sessionClient.clientVersion,
      },
    });

    // The GVS token is bound to the videoId. A cold-start token answers at
    // once and the real one is minted in the background, so a VOD never
    // waits on BotGuard (Kira).
    const coldStart = await botguard.coldStartToken(videoId);
    let webPoToken: string | undefined;
    let minting = false;
    adapter.onMintPoToken(async () => {
      if (!webPoToken && !minting) {
        minting = true;
        void botguard.mint(videoId).then((token) => {
          webPoToken = token;
          minting = false;
        });
      }
      return webPoToken ?? coldStart;
    });

    adapter.onReloadPlayerResponse(async (reloadContext) => {
      trackLog.d(`SABR asked for a fresh player response (${client})`, videoId);
      const response = await playerRequest(yt, videoId, client, reloadContext);
      const reloaded = new YT.VideoInfo([response], yt.actions, Utils.generateRandomString(16));
      adapter.setStreamingURL(await yt.session.player!.decipher(reloaded.streaming_data?.server_abr_streaming_url));
      adapter.setUstreamerConfig(
        (reloaded.player_config ?? info.player_config)?.media_common_config.media_ustreamer_request_config
          ?.video_playback_ustreamer_config,
      );
    });

    adapter.attach(player);
    this.adapter = adapter;

    adapter.setStreamingURL(await yt.session.player!.decipher(streaming.server_abr_streaming_url));
    adapter.setUstreamerConfig(info.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config);
    adapter.setServerAbrFormats(streaming.adaptive_formats.map(buildSabrFormat));

    return info.toDash({
      manifest_options: { is_sabr: true, captions_format: 'vtt', include_thumbnails: false },
    });
  }

  /** Picks Opus 251 (else AAC 140): the preferred codec's highest bitrate, avoiding DRC renditions. */
  private selectAudio(player: shaka.Player): { label: string; stats: Omit<StreamStats, 'mode'> } {
    const tracks = player.getVariantTracks().filter((t) => !/drc/i.test(t.originalAudioId ?? ''));
    const statsOf = (t: shaka.extern.Track) => ({
      codec: codecName(t.audioCodec),
      itag: (t.originalAudioId ?? '').split('-')[0] || null,
      bitrateKbps: Math.round((t.audioBandwidth ?? t.bandwidth) / 1000) || null,
      sampleRateHz: t.audioSamplingRate,
      channels: t.channelsCount,
    });
    for (const codec of this.preferredCodecs) {
      const best = tracks
        .filter((t) => t.audioCodec?.startsWith(codec))
        .sort((a, b) => (b.audioBandwidth ?? b.bandwidth) - (a.audioBandwidth ?? a.bandwidth))[0];
      if (best) {
        if (!best.active) player.selectVariantTrack(best, true);
        const itag = (best.originalAudioId ?? '').split('-')[0];
        return { label: `${itag} ${codec} ${Math.round((best.audioBandwidth ?? best.bandwidth) / 1000)}kbps`, stats: statsOf(best) };
      }
    }
    const active = player.getVariantTracks().find((t) => t.active);
    return active
      ? { label: `${active.originalAudioId} ${active.audioCodec}`, stats: statsOf(active) }
      : { label: 'unknown', stats: { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null } };
  }

  /** Resolves once the element has data to play, or rejects after the timeout. */
  private firstAudio(generation: number): Promise<void> {
    const audio = this.audio;
    if (audio.readyState >= (HTMLMediaElement.HAVE_FUTURE_DATA ?? 3)) return Promise.resolve();
    // GRIFFIN: only this stream's own refusal; an addon's failure isn't recorded there.
    const refused = this.loadRefused;
    if (refused.error) return Promise.reject(refused.error);
    return new Promise((resolve, reject) => {
      refused.raise = () => {
        clearTimeout(timer);
        audio.removeEventListener('canplay', done);
        reject(refused.error);
      };
      const done = () => {
        clearTimeout(timer);
        audio.removeEventListener('canplay', done);
        if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
        else resolve();
      };
      const timer = setTimeout(() => {
        audio.removeEventListener('canplay', done);
        reject(new Error(`no audio within ${FIRST_AUDIO_TIMEOUT_MS / 1000}s`));
      }, FIRST_AUDIO_TIMEOUT_MS);
      audio.addEventListener('canplay', done);
    });
  }

  /**
   * After the track started: if googlevideo refused this client (HTTP 401/403,
   * or stream protection saying a token is required), exclude it and pick the
   * track up on the next client where it stopped. Anything else is the
   * server's pacing or a transient failure, which the failure callback retries.
   * GRIFFIN: until the audio has run out and it still fails (streamStarved): a client YouTube stops serving
   * (about a minute in, without attestation) answers every retry with nothing, for ever.
   */
  private onShakaError(error: shaka.util.Error) {
    if (this.addonPlaying) return this.recoverAddon(error);
    const current = this.current;
    const line = `Shaka error ${error.code} (severity ${error.severity}): ${describe(error)}`;
    if (!isRefusal(error) && !this.streamStarved()) {
      trackLog.d(line, current?.videoId ?? null);
      return;
    }
    trackLog.w(line, current?.videoId ?? null);
    if (!current || error.severity !== shaka.util.Error.Severity.CRITICAL) return;
    if (this.loading) {
      this.loadRefused.error ??= error;
      this.loadRefused.raise?.();
      return;
    }
    // Recover once per track and client; later errors from the same stream are echoes.
    this.current = null;
    const resume = (exclude: boolean) => {
      if (exclude) excludeClient(current.videoId, current.client, `stream error ${error.code}`, current.signed);
      const resumeAt = this.audio.currentTime;
      const wasPlaying = !this.audio.paused;
      const options = { startSec: resumeAt, autoplay: wasPlaying, allowExclusive: this.allowExclusive };
      // GRIFFIN: a refusal in the first seconds comes while the lossless copy is still looked for: that goes on after it.
      const meta = this.onYouTube?.meta;
      const waiting = this.deferredSecondLook !== null;
      if (!meta || !(waiting || useUpgrades.getState().upgrading.includes(current.videoId))) return this.reload(current.videoId, options);
      this.reload(current.videoId, { ...options, meta, youtubeOnly: true }, ({ stream: { bitrateKbps: kbps } }) => {
        if (waiting) this.deferredSecondLook = { videoId: current.videoId, meta, kbps, inFlight: null };
        else void this.secondLook(current.videoId, meta, kbps, null, false);
      });
    };
    // GRIFFIN: a refused anonymous session is replaced, and the same client asked again; what is buffered plays on.
    if (this.direct && !current.signed && isDirectRefusal(error)) {
      const generation = this.generation;
      void renewAnonymousSession(this.direct.yt).then((fresh) => {
        if (generation === this.generation) resume(!fresh);
      });
      return;
    }
    resume(true);
  }

  /** GRIFFIN: whether the SABR stream has run dry and stays so: [STARVED_ERRORS] failures without a second to play. */
  private streamStarved(): boolean {
    if (this.loading || !this.current || this.direct || navigator.onLine === false) return false;
    const { buffered, currentTime, duration } = this.audio;
    // Only the stretch being played counts: a seek leaves others behind, before and after it.
    let end = currentTime;
    for (let i = 0; i < (buffered?.length ?? 0); i++) {
      if (buffered.start(i) <= currentTime + 0.5 && buffered.end(i) >= currentTime - 0.5) end = buffered.end(i);
    }
    const dry = end - currentTime < 1 && !(duration > 0 && end >= duration - 1);
    this.starved = { errors: dry ? (Math.abs(end - this.starved.end) > 0.5 ? 1 : this.starved.errors + 1) : 0, end };
    return this.starved.errors >= STARVED_ERRORS;
  }

  private clearLocalAudio(): void {
    if (!this.localPlaying) return;
    this.localPlaying = false;
    this.audio.muted = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  /** Plays a locally saved file directly through Chromium's media engine with Shaka detached cleanly. */
  private async playLocal(
    videoId: string,
    local: ResolvedLocalDownload,
    meta: TrackMeta | null,
    startSec: number,
    autoplay: boolean,
    generation: number,
    started: number,
  ): Promise<LoadedTrack> {
    if (this.player) {
      await this.player.unload();
      if (this.player.getMediaElement()) await this.player.detach();
    }
    this.checkCurrent(generation);
    this.adapter?.dispose();
    this.adapter = null;
    this.current = null;
    this.direct = null;
    this.proxyMedia = false;
    this.addonPlaying = null;
    this.onYouTube = null;

    this.clearLocalAudio();
    this.localPlaying = true;
    const audio = this.audio;
    audio.muted = !autoplay;

    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
        else resolve();
      };
      const onError = () => {
        cleanup();
        const code = audio.error?.code;
        reject(new Error(code ? `media error ${code}` : 'failed to load downloaded audio'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`local audio timed out after ${FIRST_AUDIO_TIMEOUT_MS / 1000}s`));
      }, FIRST_AUDIO_TIMEOUT_MS);
      const cleanup = () => {
        clearTimeout(timer);
        audio.removeEventListener('loadedmetadata', onLoaded);
        audio.removeEventListener('error', onError);
      };
      audio.addEventListener('loadedmetadata', onLoaded);
      audio.addEventListener('error', onError);
      audio.src = local.url;
      audio.load();
    });
    this.checkCurrent(generation);

    const mediaDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration) : 0;
    const durationSec = mediaDuration || local.meta?.track.durationSec || meta?.durationSec || 0;
    if (startSec > 0 && (!durationSec || startSec < durationSec)) {
      audio.currentTime = startSec;
    }
    // Loaded and (if not autoplaying) paused: unmuted now, as AutoMix and the crossfades play a preloaded deck themselves.
    audio.muted = false;

    if (autoplay) {
      await audio.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap', videoId);
        } else throw error;
      });
    }
    await this.firstAudio(generation);

    const extCodecMap: Record<string, string> = {
      flac: 'FLAC',
      m4a: 'AAC',
      mp4: 'AAC',
      aac: 'AAC',
      alac: 'ALAC',
      mp3: 'MP3',
      opus: 'Opus',
      ogg: 'Vorbis',
      wav: 'PCM',
      webm: 'Opus',
    };
    const codec = extCodecMap[local.ext.toLowerCase()] ?? local.ext.toUpperCase();
    const bitrateKbps =
      local.meta?.sizeBytes && durationSec > 0
        ? Math.round((local.meta.sizeBytes * 8) / (durationSec * 1000)) || null
        : null;
    const format = [codec, bitrateKbps ? `${bitrateKbps}kbps` : null].filter(Boolean).join(' ');
    const artwork = local.meta?.track.thumbnail ?? meta?.artworkUrl ?? null;

    trackLog.i(`playing local .${local.ext} after ${Math.round(performance.now() - started)}ms`, videoId);

    return {
      videoId,
      title: local.meta?.track.title || meta?.title || '',
      author: local.meta?.track.artists.map((a) => a.name).join(', ') || meta?.artist || '',
      durationSec,
      thumbnails: artwork ? [{ url: artwork, width: 0, height: 0 }] : [],
      client: 'Local Storage',
      addon: null,
      format,
      stream: {
        codec,
        itag: null,
        bitrateKbps,
        sampleRateHz: codec === 'FLAC' || codec === 'ALAC' ? 44100 : null,
        channels: 2,
        bitDepth: codec === 'FLAC' || codec === 'ALAC' ? 16 : null,
        mode: 'local',
      },
      loudnessDb: null,
    };
  }

  /** Stops the loaded track cleanly without leaving an audio element playing. */
  async stop(): Promise<void> {
    this.generation++;
    this.abandonTrack();
    this.current = null;
    this.direct = null;
    this.addonPlaying = null;
    await this.clearExclusiveSessionAsync();
    this.audio.muted = false;
    await this.player?.unload();
    this.clearLocalAudio();
    const hadAdapter = this.adapter !== null;
    this.adapter?.dispose();
    this.adapter = null;
    if (hadAdapter) {
      // SabrStreamingAdapter.dispose() unregisters Shaka's global http/https schemes; restore them so another deck never loses network transport.
      for (const scheme of ['http', 'https', MEDIA_SCHEME]) {
        shaka.net.NetworkingEngine.registerScheme(scheme, shaka.net.HttpFetchPlugin.parse, shaka.net.NetworkingEngine.PluginPriority.FALLBACK);
      }
    }
    collectGarbage();
  }
}

/** GRIFFIN: what the addon says it serves, unless that only names the container and the player knows better. */
export function addonCodecName(stated: string | null, decoded: string | null): string | null {
  return (isContainerOnly(stated) ? codecName(decoded) : null) ?? stated?.toUpperCase() ?? codecName(decoded);
}

/** The codec under its usual name rather than its RFC 6381 string (the phone's codecLabel). */
function codecName(codec: string | null): string | null {
  if (!codec) return null;
  if (codec.startsWith('opus')) return 'Opus';
  if (codec.startsWith('mp4a')) return 'AAC';
  if (codec.startsWith('ec-3')) return 'E-AC-3';
  if (codec.startsWith('ac-3')) return 'AC-3';
  return codec.toUpperCase();
}

/** Whether the response carries audio URLs to fetch directly (VISIONOS does; the web clients only offer SABR). */
function hasDirectAudio(info: YT.VideoInfo): boolean {
  return !!info.streaming_data?.adaptive_formats.some((f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher));
}

/** googlevideo saying no to this client, as opposed to pacing or a network blip. */
function isRefusal(error: shaka.util.Error): boolean {
  const status = error.data?.[1];
  if (error.code === shaka.util.Error.Code.BAD_HTTP_STATUS && (status === 401 || status === 403)) return true;
  // The adapter's "Server streaming error": stream protection status 3, a token is required.
  return error.code === shaka.util.Error.Code.HTTP_ERROR && error.data?.[0] === 'Server streaming error';
}

/** GRIFFIN: HTTP 403 on a direct media URL. */
function isDirectRefusal(error: unknown): boolean {
  return error instanceof shaka.util.Error && error.code === shaka.util.Error.Code.BAD_HTTP_STATUS && error.data?.[1] === 403;
}

/** GRIFFIN: [signal] ends the wait early. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });

const ALLOWED_ERROR_NAMES = new Set([
  'AbortError',
  'TimeoutError',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'NetworkError',
  'NotAllowedError',
  'NotSupportedError',
  'InvalidStateError',
  'SupersededError',
  'Error',
]);

/**
 * GRIFFIN: emits ONLY fixed error categories/codes and numeric HTTP/Shaka metrics (A2).
 * Never logs Shaka URI prefixes or arbitrary exception `.message` text.
 */
export function describePlaybackError(error: unknown): string {
  if (error instanceof shaka.util.Error) {
    const detail = error.data?.[1];
    const httpStatus = typeof detail === 'number' && Number.isFinite(detail) ? ` HTTP ${Math.trunc(detail)}` : '';
    const category =
      typeof error.category === 'number' && Number.isFinite(error.category) ? ` cat=${Math.trunc(error.category)}` : '';
    return `Shaka ${Math.trunc(error.code)}${category}${httpStatus}`;
  }
  if (error instanceof UnplayableError) return 'unplayable';
  if (error instanceof DOMException) {
    const name = ALLOWED_ERROR_NAMES.has(error.name) ? error.name : 'DOMException';
    return `DOMException:${name}`;
  }
  if (error instanceof Error) {
    return ALLOWED_ERROR_NAMES.has(error.name) ? error.name : 'Error';
  }
  return 'unknown_error';
}

const ALLOWED_EXCLUSIVE_ERROR_CATEGORIES = new Set([
  'unavailable',
  'unsupported',
  'device_lost',
  'device_busy',
  'no_device',
  'format_unsupported',
  'open_failed',
  'start_failed',
]);

/**
 * GRIFFIN: maps arbitrary WASAPI Exclusive failure details to a fixed safe error category (A2).
 * Never emits raw native driver/device names or exception `.message` text.
 */
export function describeExclusiveFailure(
  result: { fallbackReason?: string | null; error?: string | null; state?: { deviceLost?: boolean } | null } | null | undefined,
): string {
  if (!result) return 'unavailable';
  if (result.state?.deviceLost) return 'device_lost';
  const exact = (result.fallbackReason ?? result.error ?? '').trim().toLowerCase();
  if (ALLOWED_EXCLUSIVE_ERROR_CATEGORIES.has(exact)) return exact;
  const raw = `${result.fallbackReason ?? ''} ${result.error ?? ''}`;
  if (/busy|in use|audclnt_e_device_in_use/i.test(raw)) return 'device_busy';
  if (/device.*lost|invalidated|unplug/i.test(raw)) return 'device_lost';
  if (/no.*device|not found|no external|bluetooth/i.test(raw)) return 'no_device';
  if (/unsupported|format|sample.?rate|bit.?depth/i.test(raw)) return 'format_unsupported';
  return 'start_failed';
}

function describe(error: unknown): string {
  return describePlaybackError(error);
}
