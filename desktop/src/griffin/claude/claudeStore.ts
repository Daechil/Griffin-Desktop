import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SealedSecret {
  sealed: true;
  data: string;
}

interface ClaudeStoreFile {
  version: 1;
  apiKey?: SealedSecret;
}

/** Renderer-safe status snapshot; raw API keys are NEVER exposed outside Main. */
export interface ClaudeStatus {
  hasKey: boolean;
  keyRejected: boolean;
  modelGone: boolean;
  persistError: string | null;
}

export type ClaudeKeySaveError =
  | 'empty_or_invalid'
  | 'too_long'
  | 'storage_unavailable'
  | 'encrypt_failed'
  | 'write_failed'
  | 'unauthorized';

export interface ClaudeKeySaveResult {
  ok: boolean;
  error?: ClaudeKeySaveError;
  status: ClaudeStatus;
}

export const MAX_CLAUDE_API_KEY_CHARS = 512;

export interface ClaudeStoreOptions {
  filePath: string;
  crypto: SafeStorageLike;
}

/** Keeps only printable ASCII characters valid in an HTTP header (`!`..`~`). */
export function cleanApiKey(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x21 && code <= 0x7e) out += raw[i];
  }
  return out;
}

function normalizeFile(raw: unknown): ClaudeStoreFile {
  if (!raw || typeof raw !== 'object') return { version: 1 };
  const obj = raw as Partial<ClaudeStoreFile>;
  const key = obj.apiKey;
  if (key && typeof key === 'object' && key.sealed === true && typeof key.data === 'string' && key.data.length > 0) {
    return { version: 1, apiKey: { sealed: true, data: key.data } };
  }
  return { version: 1 };
}

/**
 * Main-process encrypted API key store (`%APPDATA%\Griffin\griffin-claude.json`, `0o600`, atomic `.tmp` rename).
 *
 * Security invariants:
 * - Anthropic API keys are ONLY stored encrypted via Electron `safeStorage`.
 * - If `safeStorage` is unavailable or fails during encryption (e.g. DPAPI error), any previously saved key
 *   is preserved intact and `persistError` is surfaced.
 * - Raw API keys are NEVER returned in `getStatus()` or logged anywhere.
 */
export class ClaudeKeyStore {
  private readonly filePath: string;
  private readonly crypto: SafeStorageLike;
  private data: ClaudeStoreFile;
  private cachedKey: string | null = null;
  private rejectedKey: string | null = null;
  private modelGoneFlag = false;
  private persistErrorMsg: string | null = null;

  constructor(options: ClaudeStoreOptions) {
    this.filePath = options.filePath;
    this.crypto = options.crypto;
    this.data = this.loadFromDisk();
  }

  /** Reads and decrypts the API key inside Main process only. Never forward to renderer. */
  readApiKey(): string {
    if (this.cachedKey !== null) return this.cachedKey;
    const sealed = this.data.apiKey;
    if (!sealed || !sealed.sealed) return '';
    if (!this.crypto.isEncryptionAvailable()) return '';
    try {
      const decrypted = cleanApiKey(this.crypto.decryptString(Buffer.from(sealed.data, 'base64')));
      this.cachedKey = decrypted;
      return decrypted;
    } catch {
      return '';
    }
  }

  /**
   * Stores a new API key. NEVER deletes an existing key (only `clearApiKey()` may delete) (A7).
   * Rejects empty/non-ASCII-only or >512-char inputs while preserving the existing key intact.
   */
  saveApiKey(rawKey: string): ClaudeKeySaveResult {
    if (typeof rawKey !== 'string') {
      return { ok: false, error: 'empty_or_invalid', status: this.getStatus() };
    }
    if (rawKey.length > MAX_CLAUDE_API_KEY_CHARS) {
      return { ok: false, error: 'too_long', status: this.getStatus() };
    }
    const trimmed = rawKey.trim();
    const cleaned = cleanApiKey(trimmed);
    // GRIFFIN (A7): trim outer whitespace only; reject mixed non-ASCII or internal whitespace before encrypting/saving.
    if (!cleaned || cleaned !== trimmed) {
      return { ok: false, error: 'empty_or_invalid', status: this.getStatus() };
    }

    if (!this.crypto.isEncryptionAvailable()) {
      this.persistErrorMsg = 'OS secure storage unavailable; existing Claude API key preserved';
      return { ok: false, error: 'storage_unavailable', status: this.getStatus() };
    }

    let encryptedBase64: string;
    try {
      encryptedBase64 = this.crypto.encryptString(cleaned).toString('base64');
    } catch {
      this.persistErrorMsg = 'Failed to encrypt Claude API key; existing key preserved';
      return { ok: false, error: 'encrypt_failed', status: this.getStatus() };
    }

    const nextData: ClaudeStoreFile = {
      version: 1,
      apiKey: { sealed: true, data: encryptedBase64 },
    };

    if (!this.flushToDisk(nextData)) {
      return { ok: false, error: 'write_failed', status: this.getStatus() };
    }

    this.data = nextData;
    this.cachedKey = cleaned;
    // Re-saving even the same key retries it (e.g. after topping up credits).
    this.rejectedKey = null;
    this.persistErrorMsg = null;
    return { ok: true, status: this.getStatus() };
  }

  /**
   * Convenience boolean wrapper over `saveApiKey()`. Preserves existing key on invalid/failed input (A7).
   */
  setApiKey(rawKey: string): boolean {
    return this.saveApiKey(rawKey).ok;
  }

  clearApiKey(): boolean {
    const nextData: ClaudeStoreFile = { version: 1 };
    if (!this.flushToDisk(nextData, 'delete')) {
      return false;
    }
    this.data = nextData;
    this.cachedKey = '';
    this.rejectedKey = null;
    this.persistErrorMsg = null;
    return true;
  }

  rejectKey(key: string): void {
    const cleaned = cleanApiKey(key);
    if (!cleaned) return;
    this.rejectedKey = cleaned;
  }

  clearKeyRejection(): void {
    this.rejectedKey = null;
  }

  setModelGone(gone: boolean): void {
    this.modelGoneFlag = gone;
  }

  isKeyUsable(): boolean {
    const key = this.readApiKey();
    return key.length > 0 && key !== this.rejectedKey;
  }

  isKeyRejected(): boolean {
    const key = this.readApiKey();
    return key.length > 0 && this.rejectedKey === key;
  }

  /** Renderer-safe status object (contains ZERO secret material). */
  getStatus(): ClaudeStatus {
    const key = this.readApiKey();
    const hasKey = key.length > 0 || Boolean(this.data.apiKey?.sealed && this.data.apiKey.data);
    return {
      hasKey,
      keyRejected: key.length > 0 && this.rejectedKey === key,
      modelGone: this.modelGoneFlag,
      persistError: this.persistErrorMsg,
    };
  }

  private loadFromDisk(): ClaudeStoreFile {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      return normalizeFile(parsed);
    } catch {
      return { version: 1 };
    }
  }

  private flushToDisk(nextData: ClaudeStoreFile, operation: 'write' | 'delete' = 'write'): boolean {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(nextData, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
      return true;
    } catch {
      this.persistErrorMsg =
        operation === 'delete'
          ? 'Failed to delete Claude API key from disk; existing key still stored'
          : 'Failed to write Claude API key store to disk; existing key preserved';
      return false;
    }
  }
}
