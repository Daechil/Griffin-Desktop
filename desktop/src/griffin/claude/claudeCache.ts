/**
 * Disk & memory cache manager for Griffin AI lyrics under `%APPDATA%\Griffin\lyrics-cache\`:
 * - `lyrics_translation_v3` (30 MB LRU, `.json.gz`)
 * - `lyrics_translation_kept_v1` (100 MB LRU, `.json.gz`, Claude responses & kept translations)
 * - `song_background_v1` (`.json`, 30-day TTL for `found: false`)
 * - `song_meaning_v1` (4 MB LRU, `.json`)
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const CACHE_VERSION = 3;
export const CACHE_DIR_NAME = 'lyrics_translation_v3';
export const KEPT_DIR_NAME = 'lyrics_translation_kept_v1';
export const BACKGROUND_DIR_NAME = 'song_background_v1';
export const MEANING_DIR_NAME = 'song_meaning_v1';

export const MAX_CACHE_BYTES = 30 * 1024 * 1024;
export const MAX_KEPT_BYTES = 100 * 1024 * 1024;
export const MAX_MEANING_BYTES = 4 * 1024 * 1024;
export const MISSING_BACKGROUND_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface CachedTranslationEntry {
  version: number;
  sourceLanguage: string;
  targetLanguage: string;
  texts: string[];
  engine: 'claude' | 'gemini' | 'google';
  sonnetStandIn?: boolean;
}

export interface SongBackgroundNote {
  phrase: string;
  meaning: string;
}

export interface StoredSongBackground {
  found: boolean;
  background: string;
  notes: SongBackgroundNote[];
  confidence: string;
  sources: string[];
  at: number;
  searches: number;
  language: string;
  title: string;
}

export interface StoredMeaningHighlight {
  line: string;
  note: string;
}

export interface StoredSongMeaning {
  summary: string;
  meaning: string;
  highlights: StoredMeaningHighlight[];
  background: string;
  backgroundSources: string[];
}

export interface ClaudeCacheStats {
  cacheFiles: number;
  cacheBytes: number;
  keptFiles: number;
  keptBytes: number;
  meaningFiles: number;
  meaningBytes: number;
  backgroundFiles: number;
  backgroundBytes: number;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function translationCacheKey(prefix: string, target: string, texts: readonly string[]): string {
  const parts = [prefix, target, ...texts];
  return sha256Hex(parts.join('\u0000'));
}

export class ClaudeLyricsCache {
  private readonly rootDir: string | null;
  private readonly memTranslations = new Map<string, CachedTranslationEntry>();
  private readonly memMeanings = new Map<string, StoredSongMeaning>();
  private readonly memBackgrounds = new Map<string, StoredSongBackground>();

  constructor(rootDir: string | null) {
    this.rootDir = rootDir;
  }

  private dir(name: string): string | null {
    return this.rootDir ? join(this.rootDir, name) : null;
  }

  readTranslation(key: string): { entry: CachedTranslationEntry; kept: boolean } | null {
    const mem = this.memTranslations.get(key);
    if (mem && mem.version === CACHE_VERSION) {
      this.memTranslations.delete(key);
      this.memTranslations.set(key, mem);
      return { entry: mem, kept: this.isKept(key) };
    }

    const keptDir = this.dir(KEPT_DIR_NAME);
    const cacheDir = this.dir(CACHE_DIR_NAME);
    const candidates: Array<{ path: string; kept: boolean }> = [];
    if (keptDir) candidates.push({ path: join(keptDir, `${key}.json.gz`), kept: true });
    if (cacheDir) candidates.push({ path: join(cacheDir, `${key}.json.gz`), kept: false });

    for (const candidate of candidates) {
      if (!existsSync(candidate.path)) continue;
      try {
        const raw = gunzipSync(readFileSync(candidate.path)).toString('utf8');
        const parsed = JSON.parse(raw) as CachedTranslationEntry;
        if (parsed.version !== CACHE_VERSION || !Array.isArray(parsed.texts)) continue;
        this.touch(candidate.path);
        this.putMem(this.memTranslations, key, parsed, 24);
        return { entry: parsed, kept: candidate.kept };
      } catch {
        // Ignore corrupt cache file.
      }
    }
    return null;
  }

  isKept(key: string): boolean {
    const keptDir = this.dir(KEPT_DIR_NAME);
    return keptDir ? existsSync(join(keptDir, `${key}.json.gz`)) : false;
  }

  writeTranslation(key: string, entry: CachedTranslationEntry, keep = true): void {
    this.putMem(this.memTranslations, key, entry, 24);
    const targetDir = this.dir(keep ? KEPT_DIR_NAME : CACHE_DIR_NAME);
    if (!targetDir) return;
    try {
      mkdirSync(targetDir, { recursive: true });
      const dest = join(targetDir, `${key}.json.gz`);
      const tmp = join(targetDir, `${key}.tmp`);
      writeFileSync(tmp, gzipSync(Buffer.from(JSON.stringify(entry), 'utf8')), { mode: 0o600 });
      renameSync(tmp, dest);
      this.trimDir(targetDir, '.json.gz', keep ? MAX_KEPT_BYTES : MAX_CACHE_BYTES);
      if (keep) {
        const cacheDir = this.dir(CACHE_DIR_NAME);
        const dup = cacheDir ? join(cacheDir, `${key}.json.gz`) : null;
        if (dup && existsSync(dup)) {
          try {
            unlinkSync(dup);
          } catch {
            // Ignore cleanup failure.
          }
        }
      }
    } catch {
      // Cache persistence is best-effort.
    }
  }

  readBackground(key: string, now = Date.now()): StoredSongBackground | null {
    const usable = (bg: StoredSongBackground) => bg.found || now - bg.at < MISSING_BACKGROUND_TTL_MS;
    const mem = this.memBackgrounds.get(key);
    if (mem) return usable(mem) ? mem : null;

    const bgDir = this.dir(BACKGROUND_DIR_NAME);
    if (!bgDir) return null;
    const file = join(bgDir, `${key}.json`);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredSongBackground;
      this.putMem(this.memBackgrounds, key, parsed, 64);
      return usable(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  writeBackground(key: string, bg: StoredSongBackground): void {
    this.putMem(this.memBackgrounds, key, bg, 64);
    const bgDir = this.dir(BACKGROUND_DIR_NAME);
    if (!bgDir) return;
    try {
      mkdirSync(bgDir, { recursive: true });
      const dest = join(bgDir, `${key}.json`);
      const tmp = join(bgDir, `${key}.json.tmp`);
      writeFileSync(tmp, JSON.stringify(bg), { mode: 0o600 });
      renameSync(tmp, dest);
    } catch {
      // Best-effort.
    }
  }

  readMeaning(key: string): StoredSongMeaning | null {
    const mem = this.memMeanings.get(key);
    if (mem) {
      this.memMeanings.delete(key);
      this.memMeanings.set(key, mem);
      return mem;
    }
    const dirPath = this.dir(MEANING_DIR_NAME);
    if (!dirPath) return null;
    const file = join(dirPath, `${key}.json`);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredSongMeaning;
      this.touch(file);
      this.putMem(this.memMeanings, key, parsed, 16);
      return parsed;
    } catch {
      return null;
    }
  }

  writeMeaning(key: string, meaning: StoredSongMeaning): void {
    this.putMem(this.memMeanings, key, meaning, 16);
    const dirPath = this.dir(MEANING_DIR_NAME);
    if (!dirPath) return;
    try {
      mkdirSync(dirPath, { recursive: true });
      const dest = join(dirPath, `${key}.json`);
      const tmp = join(dirPath, `${key}.tmp`);
      writeFileSync(tmp, JSON.stringify(meaning), { mode: 0o600 });
      renameSync(tmp, dest);
      this.trimDir(dirPath, '.json', MAX_MEANING_BYTES);
    } catch {
      // Best-effort.
    }
  }

  getStats(): ClaudeCacheStats {
    const measure = (name: string, suffix: string): { files: number; bytes: number } => {
      const dirPath = this.dir(name);
      if (!dirPath || !existsSync(dirPath)) return { files: 0, bytes: 0 };
      let files = 0;
      let bytes = 0;
      for (const entry of readdirSync(dirPath)) {
        if (!entry.endsWith(suffix)) continue;
        try {
          bytes += statSync(join(dirPath, entry)).size;
          files++;
        } catch {
          // Ignore raced file.
        }
      }
      return { files, bytes };
    };

    const cache = measure(CACHE_DIR_NAME, '.json.gz');
    const kept = measure(KEPT_DIR_NAME, '.json.gz');
    const meaning = measure(MEANING_DIR_NAME, '.json');
    const bg = measure(BACKGROUND_DIR_NAME, '.json');
    return {
      cacheFiles: cache.files,
      cacheBytes: cache.bytes,
      keptFiles: kept.files,
      keptBytes: kept.bytes,
      meaningFiles: meaning.files,
      meaningBytes: meaning.bytes,
      backgroundFiles: bg.files,
      backgroundBytes: bg.bytes,
    };
  }

  clear(scope: 'all' | 'cache' | 'kept' | 'meanings' | 'backgrounds'): { files: number; bytes: number } {
    let files = 0;
    let bytes = 0;

    const purge = (name: string, suffix: string) => {
      const dirPath = this.dir(name);
      if (!dirPath || !existsSync(dirPath)) return;
      for (const entry of readdirSync(dirPath)) {
        if (!entry.endsWith(suffix)) continue;
        const full = join(dirPath, entry);
        try {
          const size = statSync(full).size;
          unlinkSync(full);
          files++;
          bytes += size;
        } catch {
          // Ignore errors.
        }
      }
    };

    if (scope === 'all' || scope === 'cache') {
      purge(CACHE_DIR_NAME, '.json.gz');
      this.memTranslations.clear();
    }
    if (scope === 'all' || scope === 'kept') {
      purge(KEPT_DIR_NAME, '.json.gz');
      this.memTranslations.clear();
    }
    if (scope === 'all' || scope === 'meanings') {
      purge(MEANING_DIR_NAME, '.json');
      this.memMeanings.clear();
    }
    if (scope === 'all' || scope === 'backgrounds') {
      purge(BACKGROUND_DIR_NAME, '.json');
      this.memBackgrounds.clear();
    }

    return { files, bytes };
  }

  private putMem<T>(map: Map<string, T>, key: string, value: T, max: number): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private touch(filePath: string): void {
    try {
      const now = new Date();
      utimesSync(filePath, now, now);
    } catch {
      // Best-effort LRU touch.
    }
  }

  private trimDir(dirPath: string, suffix: string, maxBytes: number): void {
    try {
      const entries = readdirSync(dirPath)
        .filter((name) => name.endsWith(suffix))
        .map((name) => {
          const full = join(dirPath, name);
          const st = statSync(full);
          return { full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      let kept = 0;
      let over = false;
      for (const item of entries) {
        if (over || kept + item.size > maxBytes) {
          over = true;
          try {
            unlinkSync(item.full);
          } catch {
            // Ignore.
          }
        } else {
          kept += item.size;
        }
      }
    } catch {
      // Ignore.
    }
  }
}
