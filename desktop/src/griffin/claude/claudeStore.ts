import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_CLAUDE_API_KEY_CHARS,
  cleanApiKeyChars,
  maskApiKeyTail,
  validateAiApiKey,
  type AiApiKeyValidationError,
  type AiProviderId,
} from '@bitchord/shared/griffin/aiKey';

export type { AiProviderId };

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SealedSecret {
  sealed: true;
  data: string;
}

interface LegacyClaudeStoreFileV1 {
  version: 1;
  apiKey?: SealedSecret;
}

interface ClaudeStoreFileV2 {
  version: 2;
  claudeKey?: SealedSecret;
  geminiKey?: SealedSecret;
}

/** Renderer-safe status snapshot; raw API keys are NEVER exposed outside Main. */
export interface ClaudeStatus {
  hasKey: boolean;
  keyRejected: boolean;
  modelGone: boolean;
  persistError: string | null;
}

/** Per-provider status including optional masked last-4-char hint and retired model IDs (never raw key). */
export interface ProviderKeyStatus extends ClaudeStatus {
  keyTail: string | null;
  modelGoneModels?: string[];
}

/** Renderer-safe dual-provider status snapshot; raw API keys are NEVER exposed outside Main. */
export interface DualAiStatus {
  claude: ProviderKeyStatus;
  gemini: ProviderKeyStatus;
}

export type ClaudeKeySaveError =
  | AiApiKeyValidationError
  | 'storage_unavailable'
  | 'encrypt_failed'
  | 'write_failed'
  | 'store_read_failed'
  | 'unauthorized';

export interface ClaudeKeySaveResult {
  ok: boolean;
  error?: ClaudeKeySaveError;
  status: ClaudeStatus;
}

export { MAX_CLAUDE_API_KEY_CHARS };

export interface ClaudeStoreOptions {
  filePath: string;
  crypto: SafeStorageLike;
}

/** Keeps only printable ASCII characters valid in an HTTP header (`!`..`~`). */
export function cleanApiKey(raw: string): string {
  return cleanApiKeyChars(raw);
}

function isValidSealedSecret(raw: unknown): raw is SealedSecret {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<SealedSecret>;
  return candidate.sealed === true && typeof candidate.data === 'string' && candidate.data.length > 0;
}

type StoreLoadResult =
  | { ok: true; data: ClaudeStoreFileV2 }
  | { ok: false; error: 'store_read_failed' };

/**
 * Strict store file parser (fail-closed):
 * - Accepts ONLY valid `version: 1` (`{ version: 1, apiKey? }`) or `version: 2` (`{ version: 2, claudeKey?, geminiKey? }`).
 * - Rejects unknown versions, malformed payloads, or invalid sealed-secret fields so a newer/corrupt
 *   store file is NEVER silently treated as an empty v2 store and overwritten.
 */
function parseStoreFile(raw: unknown): StoreLoadResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'store_read_failed' };
  }
  const obj = raw as { version?: unknown; apiKey?: unknown; claudeKey?: unknown; geminiKey?: unknown };
  const out: ClaudeStoreFileV2 = { version: 2 };

  if (obj.version === 2) {
    if (obj.claudeKey !== undefined) {
      if (!isValidSealedSecret(obj.claudeKey)) return { ok: false, error: 'store_read_failed' };
      out.claudeKey = { sealed: true, data: obj.claudeKey.data };
    }
    if (obj.geminiKey !== undefined) {
      if (!isValidSealedSecret(obj.geminiKey)) return { ok: false, error: 'store_read_failed' };
      out.geminiKey = { sealed: true, data: obj.geminiKey.data };
    }
    return { ok: true, data: out };
  }

  if (obj.version === 1) {
    if (obj.apiKey !== undefined) {
      if (!isValidSealedSecret(obj.apiKey)) return { ok: false, error: 'store_read_failed' };
      out.claudeKey = { sealed: true, data: obj.apiKey.data };
    }
    return { ok: true, data: out };
  }

  return { ok: false, error: 'store_read_failed' };
}

function providerDisplayName(provider: AiProviderId): string {
  return provider === 'gemini' ? 'Gemini' : 'Claude';
}

function isModelForProvider(provider: AiProviderId, modelId: string): boolean {
  return provider === 'gemini' ? modelId.startsWith('gemini-') : modelId.startsWith('claude-');
}

function defaultModelIdForProvider(provider: AiProviderId): string {
  return provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'claude-haiku-5-5';
}

const STORE_READ_ERROR_MESSAGE = 'Failed to read API key store from disk; existing keys protected';

/**
 * Main-process encrypted dual AI API key store (`%APPDATA%\Griffin\griffin-claude.json`,
 * `version: 2`, `0o600`, atomic `.tmp` rename).
 *
 * Security invariants:
 * - Claude and Gemini API keys are ONLY stored encrypted via Electron `safeStorage`.
 * - Fail-closed & non-clobber (A7, P1-06):
 *   - Only `ENOENT` creates a new empty v2 store.
 *   - Any disk read error, JSON parse failure, or unknown version puts the store in a
 *     fail-closed `store_read_failed` state that blocks all saves/deletes until the file
 *     can be cleanly read again, preventing loss of previously sealed keys.
 *   - If `safeStorage` is unavailable, encryption fails, validation fails, or disk write fails,
 *     BOTH previously saved keys are preserved intact.
 * - Per-provider key generation counter guards against stale late 401/403 rejections (P2-04).
 * - Model retirement (`modelGone`) is tracked per model ID so switching models or receiving
 *   a healthy response on a model clears only that model's state (P2-04).
 * - Raw API keys are NEVER returned in `getStatus()` / `getDualStatus()` or logged anywhere.
 */
export class ClaudeKeyStore {
  private readonly filePath: string;
  private readonly crypto: SafeStorageLike;
  private data: ClaudeStoreFileV2;
  private storeReadFailed = false;
  private readonly cachedKeys: Record<AiProviderId, string | null> = { claude: null, gemini: null };
  private readonly rejectedKeys: Record<AiProviderId, string | null> = { claude: null, gemini: null };
  private readonly keyGenerations: Record<AiProviderId, number> = { claude: 0, gemini: 0 };
  private readonly modelGoneByModel = new Set<string>();
  private readonly persistErrors: Record<AiProviderId, string | null> = { claude: null, gemini: null };

  constructor(options: ClaudeStoreOptions) {
    this.filePath = options.filePath;
    this.crypto = options.crypto;
    this.data = this.loadFromDisk();
  }

  private sealedFor(provider: AiProviderId): SealedSecret | undefined {
    return provider === 'gemini' ? this.data.geminiKey : this.data.claudeKey;
  }

  private ensureReadable(): boolean {
    if (!this.storeReadFailed) return true;
    this.data = this.loadFromDisk();
    if (!this.storeReadFailed) {
      this.cachedKeys.claude = null;
      this.cachedKeys.gemini = null;
      this.persistErrors.claude = null;
      this.persistErrors.gemini = null;
      return true;
    }
    return false;
  }

  /** Monotonic per-provider key generation counter (incremented on save, delete, or rejection clear). */
  getKeyGeneration(provider: AiProviderId = 'claude'): number {
    return this.keyGenerations[provider];
  }

  /** Reads and decrypts the API key inside Main process only. Never forward to renderer. */
  readApiKey(provider: AiProviderId = 'claude'): string {
    if (this.storeReadFailed) return '';
    if (this.cachedKeys[provider] !== null) return this.cachedKeys[provider]!;
    const sealed = this.sealedFor(provider);
    if (!sealed || !sealed.sealed) return '';
    if (!this.crypto.isEncryptionAvailable()) return '';
    try {
      const decrypted = cleanApiKey(this.crypto.decryptString(Buffer.from(sealed.data, 'base64')));
      this.cachedKeys[provider] = decrypted;
      return decrypted;
    } catch {
      return '';
    }
  }

  /**
   * Stores a new API key for `provider`. NEVER deletes an existing key of either provider
   * (only `clearApiKey(provider)` may delete) (A7). Blocks writes while the on-disk store
   * is in a fail-closed read-error state (P1-06).
   */
  saveApiKey(rawKey: string, provider: AiProviderId = 'claude'): ClaudeKeySaveResult {
    const validation = validateAiApiKey(provider, rawKey);
    if (!validation.ok) {
      return { ok: false, error: validation.error, status: this.getStatus(provider) };
    }
    if (!this.ensureReadable()) {
      return { ok: false, error: 'store_read_failed', status: this.getStatus(provider) };
    }
    const cleaned = validation.key;
    const label = providerDisplayName(provider);

    if (!this.crypto.isEncryptionAvailable()) {
      this.persistErrors[provider] = `OS secure storage unavailable; existing ${label} API key preserved`;
      return { ok: false, error: 'storage_unavailable', status: this.getStatus(provider) };
    }

    let encryptedBase64: string;
    try {
      encryptedBase64 = this.crypto.encryptString(cleaned).toString('base64');
    } catch {
      this.persistErrors[provider] = `Failed to encrypt ${label} API key; existing key preserved`;
      return { ok: false, error: 'encrypt_failed', status: this.getStatus(provider) };
    }

    const nextData: ClaudeStoreFileV2 = {
      version: 2,
      ...(this.data.claudeKey ? { claudeKey: this.data.claudeKey } : {}),
      ...(this.data.geminiKey ? { geminiKey: this.data.geminiKey } : {}),
      ...(provider === 'gemini'
        ? { geminiKey: { sealed: true, data: encryptedBase64 } }
        : { claudeKey: { sealed: true, data: encryptedBase64 } }),
    };

    if (!this.flushToDisk(nextData, provider, 'write')) {
      return { ok: false, error: 'write_failed', status: this.getStatus(provider) };
    }

    this.data = nextData;
    this.cachedKeys[provider] = cleaned;
    // Re-saving even the same key bumps generation and retries it (e.g. after topping up credits).
    this.keyGenerations[provider]++;
    this.rejectedKeys[provider] = null;
    this.persistErrors[provider] = null;
    return { ok: true, status: this.getStatus(provider) };
  }

  /**
   * Convenience boolean wrapper over `saveApiKey()`. Preserves existing keys on invalid/failed input (A7).
   */
  setApiKey(rawKey: string, provider: AiProviderId = 'claude'): boolean {
    return this.saveApiKey(rawKey, provider).ok;
  }

  clearApiKey(provider: AiProviderId = 'claude'): boolean {
    if (!this.ensureReadable()) {
      return false;
    }
    const nextData: ClaudeStoreFileV2 = {
      version: 2,
      ...(provider === 'claude' ? {} : this.data.claudeKey ? { claudeKey: this.data.claudeKey } : {}),
      ...(provider === 'gemini' ? {} : this.data.geminiKey ? { geminiKey: this.data.geminiKey } : {}),
    };
    if (!this.flushToDisk(nextData, provider, 'delete')) {
      return false;
    }
    this.data = nextData;
    this.cachedKeys[provider] = '';
    this.keyGenerations[provider]++;
    this.rejectedKeys[provider] = null;
    this.persistErrors[provider] = null;
    return true;
  }

  /**
   * Marks `key` rejected for `provider` ONLY if `expectedGeneration` (when provided) matches
   * the current key generation and `key` still matches the currently stored key (P2-04).
   */
  rejectKey(key: string, provider: AiProviderId = 'claude', expectedGeneration?: number): boolean {
    const cleaned = cleanApiKey(key);
    if (!cleaned) return false;
    if (expectedGeneration !== undefined && expectedGeneration !== this.keyGenerations[provider]) {
      return false;
    }
    const current = this.readApiKey(provider);
    if (current && current !== cleaned) {
      return false;
    }
    this.rejectedKeys[provider] = cleaned;
    return true;
  }

  clearKeyRejection(provider: AiProviderId = 'claude'): void {
    this.keyGenerations[provider]++;
    this.rejectedKeys[provider] = null;
  }

  /**
   * Tracks `modelGone` per model ID (P2-04). When `modelId` is omitted:
   * - `gone === false` clears all retired models for `provider`.
   * - `gone === true` marks the default model of `provider`.
   */
  setModelGone(gone: boolean, provider: AiProviderId = 'claude', modelId?: string): void {
    const cleanModel = modelId?.trim();
    if (cleanModel) {
      if (gone) this.modelGoneByModel.add(cleanModel);
      else this.modelGoneByModel.delete(cleanModel);
      return;
    }
    if (gone) {
      this.modelGoneByModel.add(defaultModelIdForProvider(provider));
    } else {
      for (const id of [...this.modelGoneByModel]) {
        if (isModelForProvider(provider, id)) this.modelGoneByModel.delete(id);
      }
    }
  }

  isModelGone(modelId: string): boolean {
    return this.modelGoneByModel.has(modelId);
  }

  getModelGoneModels(provider: AiProviderId = 'claude'): string[] {
    return [...this.modelGoneByModel].filter((id) => isModelForProvider(provider, id)).sort();
  }

  isKeyUsable(provider: AiProviderId = 'claude'): boolean {
    if (this.storeReadFailed) return false;
    const key = this.readApiKey(provider);
    return key.length > 0 && key !== this.rejectedKeys[provider];
  }

  isKeyRejected(provider: AiProviderId = 'claude'): boolean {
    if (this.storeReadFailed) return false;
    const key = this.readApiKey(provider);
    return key.length > 0 && this.rejectedKeys[provider] === key;
  }

  isStoreReadFailed(): boolean {
    return this.storeReadFailed;
  }

  /** Renderer-safe single-provider status object (contains ZERO secret material). */
  getStatus(provider: AiProviderId = 'claude', modelId?: string): ClaudeStatus {
    if (this.storeReadFailed) {
      return {
        hasKey: false,
        keyRejected: false,
        modelGone: false,
        persistError: STORE_READ_ERROR_MESSAGE,
      };
    }
    const key = this.readApiKey(provider);
    const sealed = this.sealedFor(provider);
    const hasKey = key.length > 0 || Boolean(sealed?.sealed && sealed.data);
    const cleanModel = modelId?.trim();
    const modelGone = cleanModel
      ? this.modelGoneByModel.has(cleanModel)
      : this.getModelGoneModels(provider).length > 0;
    return {
      hasKey,
      keyRejected: key.length > 0 && this.rejectedKeys[provider] === key,
      modelGone,
      persistError: this.persistErrors[provider],
    };
  }

  /** Renderer-safe dual-provider status snapshot with optional masked tail hints (last 4 chars only). */
  getDualStatus(): DualAiStatus {
    const build = (provider: AiProviderId): ProviderKeyStatus => {
      const base = this.getStatus(provider);
      const key = this.readApiKey(provider);
      return {
        ...base,
        keyTail: key ? maskApiKeyTail(key) : null,
        modelGoneModels: this.getModelGoneModels(provider),
      };
    };
    return {
      claude: build('claude'),
      gemini: build('gemini'),
    };
  }

  private loadFromDisk(): ClaudeStoreFileV2 {
    let rawText: string;
    try {
      rawText = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.storeReadFailed = false;
        return { version: 2 };
      }
      this.storeReadFailed = true;
      return { version: 2 };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      this.storeReadFailed = true;
      return { version: 2 };
    }

    const result = parseStoreFile(parsed);
    if (!result.ok) {
      this.storeReadFailed = true;
      return { version: 2 };
    }

    this.storeReadFailed = false;
    return result.data;
  }

  private flushToDisk(
    nextData: ClaudeStoreFileV2,
    provider: AiProviderId,
    operation: 'write' | 'delete' = 'write',
  ): boolean {
    const label = providerDisplayName(provider);
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(nextData, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
      return true;
    } catch {
      this.persistErrors[provider] =
        operation === 'delete'
          ? `Failed to delete ${label} API key from disk; existing key still stored`
          : `Failed to write ${label} API key store to disk; existing key preserved`;
      return false;
    }
  }
}
