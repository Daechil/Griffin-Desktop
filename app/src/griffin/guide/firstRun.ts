/**
 * Who gets the first-run guide, decided once from what earlier launches left
 * behind. Starting the app writes to both places this looks at (storage at
 * module load, settings.json in startConfigSync), so this file imports nothing
 * and ./boot, which runs it, is the first import in main.tsx.
 *
 * When in doubt the guide stays away: Settings › Help & tips always has it.
 */
export const GUIDE_KEY = 'griffin:guide:v1';

/** The one-time tips, most important first: when two could show, the earlier one does. */
export const TIP_IDS = [
  'full_screen',
  'lyrics_translate',
  'lyrics_reading',
  'lyrics_furigana',
  'lyrics_ai',
  'sources',
  'up_next',
  'listen_together',
  'spotify_playlist',
  'connect',
] as const;
export type TipId = (typeof TIP_IDS)[number];

/** What `griffin:guide:v1` holds. No key, no account: only what was shown. */
export interface GuideRecord {
  state: 'pending' | 'done';
  closedTips: TipId[];
  /** "Start without AI?" has been asked. */
  aiAsked: boolean;
  /** The guide ended without an AI key, which is who the AI tip is for. */
  aiSkipped: boolean;
}

/** `new`: show the guide. `existing`: used before the guide existed. `decided`: an earlier launch settled it. */
export type FirstRunVerdict = 'new' | 'existing' | 'decided';

export interface GuideStorage {
  keys(): string[];
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface FirstRunConfig {
  get(): Promise<Record<string, unknown> | null>;
  /** Whether settings.json was on disk when the app started, readable or not. */
  hadFile?(): Promise<boolean>;
}

const TRACE = /^(bitchord|griffin):/;

async function settingsFileLeft(config: FirstRunConfig | undefined): Promise<boolean> {
  if (!config) return true;
  try {
    const [saved, hadFile] = await Promise.all([config.get(), config.hadFile?.() ?? false]);
    return !saved || hadFile || 'player' in saved;
  } catch {
    return true;
  }
}

export async function decideFirstRun(storage: GuideStorage, config: FirstRunConfig | undefined): Promise<FirstRunVerdict> {
  const write = (record: GuideRecord) => storage.set(GUIDE_KEY, JSON.stringify(record));
  try {
    if (storage.get(GUIDE_KEY) !== null) return 'decided';
    const used = storage.keys().some((key) => TRACE.test(key)) || (await settingsFileLeft(config));
    if (used) {
      write({ state: 'done', closedTips: [...TIP_IDS], aiAsked: false, aiSkipped: false });
      return 'existing';
    }
    write({ state: 'pending', closedTips: [], aiAsked: false, aiSkipped: false });
    return 'new';
  } catch {
    // Storage is blocked: nothing could be remembered, so nothing is shown.
    return 'existing';
  }
}

/** Runs the decision against this window. The website has no guide and keeps no record. */
export function bootFirstRun(): Promise<FirstRunVerdict> {
  const api = (window as { bitchordDesktop?: { config?: FirstRunConfig } }).bitchordDesktop;
  if (!api) return Promise.resolve('decided');
  return decideFirstRun(
    {
      keys: () => Object.keys(localStorage),
      get: (key) => localStorage.getItem(key),
      set: (key, value) => localStorage.setItem(key, value),
    },
    api.config,
  );
}
