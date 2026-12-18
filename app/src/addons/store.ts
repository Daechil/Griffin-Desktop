import { create } from 'zustand';
import { config } from '@/config';
import { desktop } from '@/desktop';
import { getBridge } from '@/extension/bridge';
import { clearSessionFailuresForSource } from '@/griffin/lossless/losslessState';
import { t as i18nT } from '@/i18n';
import { trackLog } from '@/playback/trackLog';
import { isMuzoUrl, MUZO_ENDPOINT, MUZO_LABEL, normalizeMuzoUrl } from '@bitchord/shared/griffin/muzo';
import { AddonClient, AddonNotFound, AddonRejected, AddonUnavailable, endpoint, manifestUrl, normalizeBase, redact } from './client';
import {
  displayNameOf,
  isPlayable,
  parseManifest,
  qualityOptions,
  sanitizeUserAgent,
  type AddonManifest,
  type AddonQualityOption,
} from './models';

export const isMuzoAddon = (source: Pick<AddonConfig, 'baseUrl'>): boolean => isMuzoUrl(source.baseUrl);

/**
 * The user's addons (SourceRegistry.kt, addons only: the desktop app's other
 * source is YouTube Music, which is always there and always last). The list
 * order is the order they're asked in. Kept by the desktop app, encrypted:
 * an addon URL can carry its user's private token.
 */
export interface AddonConfig {
  id: string;
  /** What the addon calls itself (its manifest's name), or what the user typed. */
  label: string;
  baseUrl: string;
  enabled: boolean;
  /** The manifest's `quality` choices as it last said, and the user's pick (null: the first). */
  qualityOptions: AddonQualityOption[];
  pickedQuality: string | null;
  /** The manifest's `bitchordAuth` as it last said; null until read, false for an outdated addon. */
  bitchordAuth: boolean | null;
  /** The manifest's `allowDownloads` as it last said; null or absent until read, which counts as allowed. */
  downloadsAllowed?: boolean | null;
  // GRIFFIN: optional per-addon custom User-Agent override
  userAgent?: string;
}

export type AddonHealth =
  | { kind: 'ok'; detail: string | null }
  /** Wrong in a way retrying won't fix: a bad URL, a refused verification. */
  | { kind: 'rejected'; reason: string }
  /** Down for now; still used, and asked again next track. */
  | { kind: 'unreachable'; reason: string };

const SETTINGS_KEY = 'bitchord:addons';

interface AddonsState {
  loaded: boolean;
  sources: AddonConfig[];
  /** Play a YouTube Music track from an addon when one has it, before trying YouTube. */
  playFromAddons: boolean;
  /**
   * The phone's Direct Source Stream: a track waits for the addons and plays
   * from one from its first note, with YouTube only the fallback. Off, a track
   * starts on whichever answers first and a better copy is swapped in mid-song.
   */
  directSourceStream: boolean;
  /** The phone's "Track length tolerance": how far a substitute's runtime may sit from the recording's. */
  lengthSlackSec: number;
  setPlayFromAddons: (on: boolean) => void;
  setDirectSourceStream: (on: boolean) => void;
  setLengthSlackSec: (sec: number) => void;
}

/** The phone's bounds and default (AppSettings.*_UPGRADE_LENGTH_SLACK_SECONDS). */
export const MIN_LENGTH_SLACK_SEC = 0;
export const MAX_LENGTH_SLACK_SEC = 10;
export const DEFAULT_LENGTH_SLACK_SEC = 5;

type Settings = Pick<AddonsState, 'playFromAddons' | 'directSourceStream' | 'lengthSlackSec'>;

const clampSlack = (sec: number) => Math.min(MAX_LENGTH_SLACK_SEC, Math.max(MIN_LENGTH_SLACK_SEC, Math.round(sec)));

function loadSettings(): Settings {
  const defaults: Settings = { playFromAddons: true, directSourceStream: false, lengthSlackSec: DEFAULT_LENGTH_SLACK_SEC };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Settings>;
    return {
      playFromAddons: saved.playFromAddons ?? defaults.playFromAddons,
      directSourceStream: saved.directSourceStream ?? defaults.directSourceStream,
      lengthSlackSec: typeof saved.lengthSlackSec === 'number' ? clampSlack(saved.lengthSlackSec) : defaults.lengthSlackSec,
    };
  } catch {
    return defaults;
  }
}

export const useAddons = create<AddonsState>()((set, get) => {
  const save = (patch: Partial<Settings>) => {
    set(patch);
    const { playFromAddons, directSourceStream, lengthSlackSec } = get();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ playFromAddons, directSourceStream, lengthSlackSec }));
  };
  return {
    loaded: !config.desktop,
    sources: [],
    ...loadSettings(),
    setPlayFromAddons: (playFromAddons) => save({ playFromAddons }),
    setDirectSourceStream: (directSourceStream) => save({ directSourceStream }),
    setLengthSlackSec: (sec) => save({ lengthSlackSec: clampSlack(sec) }),
  };
});

/** The listener's length tolerance, in seconds. */
export const lengthSlackSec = () => useAddons.getState().lengthSlackSec;

// ── Clients: one per source, kept while its address and pick are unchanged ──────

const clients = new Map<string, { client: AddonClient; baseUrl: string; picked: string | null; userAgent: string | undefined }>();

export function clientFor(source: AddonConfig): AddonClient {
  const held = clients.get(source.id);
  const ua = sanitizeUserAgent(source.userAgent);
  if (held && held.baseUrl === source.baseUrl && held.picked === source.pickedQuality && held.userAgent === ua) return held.client;
  held?.client.clear();
  const client = new AddonClient(source.baseUrl, source.pickedQuality, ua);
  clients.set(source.id, { client, baseUrl: source.baseUrl, picked: source.pickedQuality, userAgent: ua });
  return client;
}

/** The enabled addons, in the order they're asked. */
export function activeAddons(): AddonConfig[] {
  return useAddons.getState().sources.filter((s) => s.enabled && s.baseUrl);
}

export function addonById(id: string): AddonConfig | null {
  return useAddons.getState().sources.find((s) => s.id === id) ?? null;
}

/** "Unified (Quality First)", else the host. Never blank. */
export function addonName(source: AddonConfig): string {
  if (source.label.trim()) return source.label;
  try {
    return new URL(source.baseUrl).host;
  } catch {
    return 'Addon';
  }
}

// ── Loading and saving, through the desktop app ───────────────────────────────

async function waitForBridge(): Promise<ReturnType<typeof getBridge>> {
  for (let i = 0; i < 100; i++) {
    const bridge = getBridge();
    if (bridge) return bridge;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

let loading: Promise<void> | null = null;

/** Reads the stored list once; every reader awaits this. */
export function ensureAddonsLoaded(): Promise<void> {
  if (!config.desktop) return Promise.resolve();
  loading ??= (async () => {
    try {
      const bridge = await waitForBridge();
      const answer = bridge ? await bridge.call('addon.loadSources', {}) : { sources: null };
      const sources = (answer.sources ?? []).flatMap((raw) => {
        const s = raw as Partial<AddonConfig>;
        return s && typeof s.id === 'string' && typeof s.baseUrl === 'string'
          ? [
              {
                id: s.id,
                label: s.label ?? '',
                baseUrl: s.baseUrl,
                enabled: s.enabled !== false,
                qualityOptions: Array.isArray(s.qualityOptions) ? s.qualityOptions : [],
                pickedQuality: s.pickedQuality ?? null,
                bitchordAuth: s.bitchordAuth ?? null,
                downloadsAllowed: s.downloadsAllowed ?? null,
                // GRIFFIN: restore optional per-addon custom User-Agent
                ...(sanitizeUserAgent(s.userAgent) ? { userAgent: sanitizeUserAgent(s.userAgent) } : {}),
              },
            ]
          : [];
      });
      useAddons.setState({ sources, loaded: true });
    } catch (error) {
      trackLog.w(`addons: couldn’t read the saved list: ${String(error)}`);
      useAddons.setState({ loaded: true });
    }
  })();
  return loading;
}

function publish(next: AddonConfig[]): void {
  const previous = useAddons.getState().sources;
  useAddons.setState({ sources: next });
  // A removed addon's answers describe a server that's no longer selected.
  for (const old of previous) {
    if (!next.some((s) => s.id === old.id)) {
      clients.get(old.id)?.client.clear();
      clients.delete(old.id);
    }
  }
  void getBridge()
    ?.call('addon.saveSources', { sources: next })
    .catch((error: unknown) => trackLog.w(`addons: couldn’t save the list: ${String(error)}`));
}

export const addonsEditor = {
  add(source: AddonConfig) {
    const current = useAddons.getState().sources;
    // GRIFFIN: newly saved Muzo addon is placed at top priority; subsequent manual ordering & toggles are preserved.
    if (isMuzoUrl(source.baseUrl)) {
      const normalized: AddonConfig = {
        ...source,
        label: source.label.trim() || MUZO_LABEL,
        baseUrl: MUZO_ENDPOINT,
        qualityOptions: [],
        pickedQuality: null,
        bitchordAuth: false,
      };
      delete normalized.userAgent;
      publish([normalized, ...current]);
      return;
    }
    publish([...current, source]);
  },
  update(source: AddonConfig) {
    clearSessionFailuresForSource(source.id);
    publish(useAddons.getState().sources.map((s) => (s.id === source.id ? source : s)));
  },
  remove(id: string) {
    clearSessionFailuresForSource(id);
    void desktop?.griffinLossless?.muzoDeleteKey?.(id);
    publish(useAddons.getState().sources.filter((s) => s.id !== id));
  },
  setEnabled(id: string, enabled: boolean) {
    clearSessionFailuresForSource(id);
    publish(useAddons.getState().sources.map((s) => (s.id === id ? { ...s, enabled } : s)));
  },
  setPickedQuality(id: string, picked: string | null) {
    clearSessionFailuresForSource(id);
    publish(useAddons.getState().sources.map((s) => (s.id === id ? { ...s, pickedQuality: picked } : s)));
  },
  // GRIFFIN: update optional per-addon custom User-Agent (trimmed & sanitized; omitted when empty)
  setUserAgent(id: string, rawUserAgent: string | null | undefined) {
    clearSessionFailuresForSource(id);
    const userAgent = sanitizeUserAgent(rawUserAgent);
    publish(
      useAddons.getState().sources.map((s) => {
        if (s.id !== id) return s;
        const next = { ...s };
        if (userAgent) next.userAgent = userAgent;
        else delete next.userAgent;
        return next;
      }),
    );
  },
  /** Moves [id] one place up (-1) or down (+1): the order they're asked in. */
  move(id: string, by: -1 | 1) {
    const list = [...useAddons.getState().sources];
    const at = list.findIndex((s) => s.id === id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= list.length) return;
    [list[at], list[to]] = [list[to]!, list[at]!];
    publish(list);
  },
};

/** Records what an addon's manifest said, when it changed (SourceRegistry.updatePolicy). */
export function recordPolicy(id: string, manifest: AddonManifest | null): void {
  const current = addonById(id);
  if (!current) return;
  const options = manifest ? qualityOptions(manifest) : current.qualityOptions;
  const auth = manifest ? manifest.requiresBitChordAuth : false;
  const downloadsAllowed = manifest ? manifest.downloadsAllowed : (current.downloadsAllowed ?? true);
  if (
    current.bitchordAuth === auth &&
    (current.downloadsAllowed ?? true) === downloadsAllowed &&
    JSON.stringify(current.qualityOptions) === JSON.stringify(options)
  ) {
    return;
  }
  addonsEditor.update({ ...current, qualityOptions: options, bitchordAuth: auth, downloadsAllowed });
}

// ── Adding: what is at a URL ──────────────────────────────────────────────────

/**
 * Works out what is at [url] and returns a config that speaks to it, or a
 * line for the user saying what was found instead (SourceFormats.identify).
 * The manifest first, then the pasted document itself, then a bare `/search`:
 * an addon that never published a manifest still works.
 */
export async function identifyAddon(raw: string, existing?: AddonConfig, rawUserAgent?: string | null): Promise<AddonConfig> {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AddonRejected('That is not a web address BitChord can open');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new AddonRejected('Addons are reached over HTTP(S)');
  const base = normalizeBase(raw);
  // GRIFFIN: use optional custom User-Agent during addon identification too
  const userAgent = sanitizeUserAgent(rawUserAgent ?? existing?.userAgent);
  const probe = new AddonClient(base, null, userAgent);
  const fromManifest = (manifest: AddonManifest): AddonConfig => {
    const options = qualityOptions(manifest);
    return {
      id: existing?.id ?? crypto.randomUUID(),
      label: displayNameOf(manifest),
      baseUrl: base,
      enabled: existing?.enabled ?? true,
      qualityOptions: options,
      // The address may now name a different addon, whose list this pick was never on.
      pickedQuality: options.some((o) => o.value === existing?.pickedQuality) ? existing!.pickedQuality : null,
      bitchordAuth: manifest.requiresBitChordAuth,
      downloadsAllowed: manifest.downloadsAllowed,
      ...(userAgent ? { userAgent } : {}),
    };
  };

  let firstFailure: unknown = null;
  try {
    return fromManifest(await probe.manifest());
  } catch (error) {
    firstFailure = error;
  }
  // A manifest under another name: the document that was pasted.
  const pasted = parsed.pathname.split('/').pop() ?? '';
  if (/\.json$/i.test(pasted) && pasted.toLowerCase() !== 'manifest.json') {
    try {
      const document = parseManifest(await probe.fetchDocument(endpoint(base, [pasted])));
      if (document.id && isPlayable(document)) return fromManifest(document);
    } catch {
      // Falls through to the search probe.
    }
  }
  try {
    await probe.probeSearch();
    trackLog.d(`addons: ${redact(base)} has no manifest, but /search answered`);
    return { ...fromManifest({ id: base, name: '', version: '', resources: ['search', 'stream'], settings: [], downloadsAllowed: true, requiresBitChordAuth: false }), bitchordAuth: false };
  } catch {
    // The manifest's failure says more than the probe's.
  }
  if (firstFailure instanceof AddonRejected || firstFailure instanceof AddonUnavailable) throw firstFailure;
  if (firstFailure instanceof AddonNotFound) throw new AddonRejected(`Nothing at ${manifestUrl(base).replace(/\?.*$/, '')}`);
  throw new AddonUnavailable('Nothing answered at that address');
}

/**
 * The address another configured addon already uses, or null. Scheme and host
 * compared without case; the path and query with it, since either can hold a
 * token and two tokens differing in case are two credentials.
 */
export function duplicateOf(raw: string, exceptId?: string): AddonConfig | null {
  const canonical = (value: string) => {
    const muzo = normalizeMuzoUrl(value);
    if (muzo) return muzo;
    try {
      const u = new URL(normalizeBase(value));
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    } catch {
      return value.trim();
    }
  };
  const wanted = canonical(raw);
  return useAddons.getState().sources.find((s) => s.id !== exceptId && canonical(s.baseUrl) === wanted) ?? null;
}

/**
 * Whether [source] is there and usable (AddonSource.health): the manifest
 * answers it, and for an addon asking for auth, whether this computer can be
 * verified. An addon with no manifest is healthy once its search answers.
 */
export async function checkHealth(source: AddonConfig): Promise<AddonHealth> {
  // GRIFFIN: Muzo uses quota-free Main-process `/api/v1/user/me` verification (no manifest or /search).
  if (isMuzoUrl(source.baseUrl)) {
    const result = await desktop?.griffinLossless?.muzoTestKey?.(source.id);
    if (!result) {
      return { kind: 'unreachable', reason: i18nT('settingsAddons.muzoNetworkError') };
    }
    if (result.ok) {
      return { kind: 'ok', detail: null };
    }
    if (result.kind === 'rate_limited') {
      return { kind: 'unreachable', reason: i18nT('settingsAddons.muzoRateLimited') };
    }
    if (result.errorCode === 'key_required') {
      return { kind: 'rejected', reason: i18nT('settingsAddons.muzoKeyRequired') };
    }
    if (result.errorCode === 'redirect_blocked') {
      return { kind: 'rejected', reason: i18nT('settingsAddons.muzoRedirectBlocked') };
    }
    if (result.kind === 'rejected') {
      return {
        kind: 'rejected',
        reason: result.reason ? i18nT('settingsAddons.muzoKeyRefusedDetail', { detail: result.reason }) : i18nT('settingsAddons.muzoKeyRefused'),
      };
    }
    return {
      kind: 'unreachable',
      reason: result.reason ?? i18nT('settingsAddons.muzoNetworkError'),
    };
  }
  const client = clientFor(source);
  try {
    const manifest = await client.manifest();
    recordPolicy(source.id, manifest);
    if (manifest.requiresBitChordAuth) {
      try {
        await client.checkAuth();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return error instanceof AddonRejected ? { kind: 'rejected', reason } : { kind: 'unreachable', reason };
      }
    }
    // The name is the row's title already; the version is what's new here.
    return { kind: 'ok', detail: manifest.version ? `v${manifest.version}` : null };
  } catch (failure) {
    if (failure instanceof AddonRejected) recordPolicy(source.id, null);
    try {
      await client.probeSearch();
      return { kind: 'ok', detail: 'no manifest, search works' };
    } catch {
      // The manifest's failure is the one to show.
    }
    const reason = failure instanceof Error ? failure.message : 'Couldn’t reach the addon';
    return failure instanceof AddonRejected ? { kind: 'rejected', reason } : { kind: 'unreachable', reason };
  }
}
