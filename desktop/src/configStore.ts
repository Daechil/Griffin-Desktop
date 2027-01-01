// GRIFFIN: upstream BitChord-PC 4533ab34 (guard config flushes and fall back to userData/config)
import { configJsonExists, readConfigJson, writeConfigJson } from './appPaths';

const SETTINGS_FILE = 'settings.json';

let cache: Record<string, unknown> = {};
let loaded = false;
let hadFile = false;
let dirty = false;
let writing: ReturnType<typeof setTimeout> | undefined;

function load(): void {
  if (loaded) return;
  loaded = true;
  hadFile = configJsonExists(SETTINGS_FILE);
  const raw = readConfigJson(SETTINGS_FILE);
  cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

// GRIFFIN: the first-run guide is only for a PC that has never had a settings file.
/** Whether settings.json was there when this launch first looked, readable or not. */
export function configHadFile(): boolean {
  load();
  return hadFile;
}

/** A snapshot of everything saved so far. */
export function configGet(): Record<string, unknown> {
  load();
  return structuredClone(cache);
}

/** Merges [patch] into the saved config and schedules a debounced write. */
export function configSet(patch: Record<string, unknown>): void {
  load();
  for (const [key, value] of Object.entries(patch)) {
    cache[key] = structuredClone(value);
  }
  dirty = true;
  scheduleFlush();
}

/** Writes immediately if there are pending changes, for quitting. */
export function configFlush(): void {
  if (writing) {
    clearTimeout(writing);
    writing = undefined;
  }
  if (!dirty) return;
  if (writeConfigJson(SETTINGS_FILE, cache)) {
    dirty = false;
  }
}

function scheduleFlush(): void {
  if (writing) clearTimeout(writing);
  writing = setTimeout(() => {
    writing = undefined;
    configFlush();
  }, 250);
}