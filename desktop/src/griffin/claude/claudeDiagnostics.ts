/**
 * TypeScript port of Griffin-Desktop `ClaudeDiagnostics.kt`.
 *
 * Keeps the last 50 Claude API request outcomes in a ring buffer on disk
 * (`claude_diagnostics_v1.json`) for troubleshooting. Strictly excludes API keys
 * and raw copyrighted lyric text.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type ClaudeFailure =
  | 'COOLDOWN'
  | 'BUDGET'
  | 'DAILY_BUDGET'
  | 'KEY_REJECTED'
  | 'NO_CREDIT'
  | 'RATE_LIMIT'
  | 'OVERLOADED'
  | 'SERVER_ERROR'
  | 'BAD_REQUEST'
  | 'MODEL_GONE'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'REFUSAL'
  | 'CUT_OFF'
  | 'LINE_MISMATCH'
  | 'BAD_ANSWER'
  | 'ERROR';

export const PURPOSE_TRANSLATE = 'translate';
export const PURPOSE_MEANING = 'meaning';
export const PURPOSE_ORIGINAL_NAME = 'original_name';
export const PURPOSE_READING = 'reading';
export const PURPOSE_BACKGROUND = 'background';
export const PURPOSE_FURIGANA = 'furigana';

export interface ClaudeDiagnosticsEntry {
  at: number;
  purpose: string;
  model: string;
  failure: ClaudeFailure | null;
  httpCode: number | null;
  stopReason: string | null;
  elapsedMs: number;
  linesAsked: number | null;
  linesGot: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searches: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  detail: string | null;
}

const MAX_ENTRIES = 50;
const MAX_DETAIL_CHARS = 160;
const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[^\s"'`,;:)}]+/gi,
  /\bbearer\s+[a-z0-9._~+/=-]{8,}/gi,
  /(?:x-api-key|x-zarz-signature|x-zarz-session|session_secret|authorization)\s*[:=]\s*[^\s"'`,;:)}]+/gi,
];

function sanitizeDetail(detail: string | null | undefined): string | null {
  if (!detail) return null;
  let cleaned = detail;
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[redacted]');
  }
  // Strip control characters and non-ASCII text so echoed lyrics or raw upstream snippets never persist.
  cleaned = cleaned
    .replace(/\r?\n/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_DETAIL_CHARS);
}

export class ClaudeDiagnosticsLog {
  private readonly filePath: string | null;
  private entries: ClaudeDiagnosticsEntry[] = [];
  private loaded = false;

  constructor(filePath: string | null) {
    this.filePath = filePath;
  }

  list(): ClaudeDiagnosticsEntry[] {
    this.ensureLoaded();
    return [...this.entries];
  }

  record(entry: ClaudeDiagnosticsEntry): void {
    this.ensureLoaded();
    const cleaned: ClaudeDiagnosticsEntry = {
      ...entry,
      detail: sanitizeDetail(entry.detail),
    };
    this.entries = [cleaned, ...this.entries].slice(0, MAX_ENTRIES);
    this.save();
  }

  clear(): void {
    this.loaded = true;
    this.entries = [];
    this.save();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        const disk = parsed
          .filter(
            (item): item is ClaudeDiagnosticsEntry =>
              Boolean(item && typeof item === 'object' && typeof (item as ClaudeDiagnosticsEntry).at === 'number'),
          )
          .map((item) => ({ ...item, detail: sanitizeDetail(item.detail) }));
        this.entries = [...this.entries, ...disk].slice(0, MAX_ENTRIES);
      }
    } catch {
      // Ignore missing/unreadable log file.
    }
  }

  private save(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(this.entries, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch {
      // Never throw on diagnostics persistence failure.
    }
  }
}
