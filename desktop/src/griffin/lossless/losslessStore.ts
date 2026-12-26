import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { maskMuzoKeyHint, validateMuzoApiKey } from '@bitchord/shared/griffin/muzo';
import type { ZarzSessionStorage } from './zarzSession';

export type LosslessProviderId = 'tidal' | 'qobuz';
export type LosslessAuthMode = 'external' | 'in-app';

export interface Sealed {
  sealed: boolean;
  data: string;
}

export interface LosslessProviderPersisted {
  enabled: boolean;
  priority: number;
  record?: Sealed;
}

export interface LosslessStoreFile {
  version: 1;
  autoVerify: boolean;
  authMode: LosslessAuthMode;
  /** Set once the user picks `authMode`; without it a stored `'external'` is only the old default. */
  authModeChosen?: true;
  providers: Record<LosslessProviderId, LosslessProviderPersisted>;
  /** Encrypted Muzo personal API keys indexed by addon configId (`safeStorage` ONLY). */
  muzoKeys?: Record<string, Sealed>;
}

/** Renderer-safe Muzo key status; raw API keys are NEVER exposed outside Main. */
export interface MuzoKeyStatus {
  hasKey: boolean;
  maskedHint: string | null;
  cooldownUntilMs: number;
  lastPersistError: string | null;
}

export type MuzoKeySaveError =
  | 'empty_or_invalid'
  | 'too_long'
  | 'storage_unavailable'
  | 'encrypt_failed'
  | 'write_failed'
  | 'unauthorized';

export interface MuzoKeySaveResult {
  ok: boolean;
  error?: MuzoKeySaveError;
  status: MuzoKeyStatus;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface LosslessStoreOptions {
  filePath: string;
  crypto: SafeStorageLike;
}

const KEY_TO_PROVIDER: Record<string, LosslessProviderId> = {
  'zarz_session_tidal-web': 'tidal',
  'zarz_session_qobuz-web': 'qobuz',
};

function defaultFile(): LosslessStoreFile {
  return {
    version: 1,
    autoVerify: false,
    authMode: 'in-app',
    providers: {
      tidal: { enabled: false, priority: 0 },
      qobuz: { enabled: false, priority: 1 },
    },
  };
}

function normalizeFile(raw: unknown): LosslessStoreFile {
  const base = defaultFile();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<LosslessStoreFile>;
  // GRIFFIN: up to v3.0.0-beta.14 every file stored `'external'` with no UI to pick it, so only a marked choice counts.
  const authModeChosen = obj.authModeChosen === true;
  const authMode: LosslessAuthMode = authModeChosen && obj.authMode === 'external' ? 'external' : 'in-app';
  const providers = (obj.providers ?? {}) as Partial<Record<LosslessProviderId, Partial<LosslessProviderPersisted>>>;

  const readProvider = (id: LosslessProviderId, fallbackPriority: number): LosslessProviderPersisted => {
    const p = providers[id];
    const rec =
      p?.record && typeof p.record === 'object' && typeof p.record.data === 'string' && typeof p.record.sealed === 'boolean'
        ? { sealed: p.record.sealed, data: p.record.data }
        : undefined;
    return {
      enabled: p?.enabled === true,
      priority: typeof p?.priority === 'number' && Number.isFinite(p.priority) ? p.priority : fallbackPriority,
      ...(rec ? { record: rec } : {}),
    };
  };

  const muzoKeys: Record<string, Sealed> = {};
  if (obj.muzoKeys && typeof obj.muzoKeys === 'object' && !Array.isArray(obj.muzoKeys)) {
    for (const [keyId, entry] of Object.entries(obj.muzoKeys)) {
      if (
        keyId.trim() &&
        entry &&
        typeof entry === 'object' &&
        entry.sealed === true &&
        typeof entry.data === 'string' &&
        entry.data.length > 0
      ) {
        muzoKeys[keyId] = { sealed: true, data: entry.data };
      }
    }
  }

  return {
    version: 1,
    autoVerify: obj.autoVerify === true,
    authMode,
    ...(authModeChosen ? { authModeChosen } : {}),
    providers: {
      tidal: readProvider('tidal', 0),
      qobuz: readProvider('qobuz', 1),
    },
    ...(Object.keys(muzoKeys).length > 0 ? { muzoKeys } : {}),
  };
}

/**
 * Main-process encrypted store for built-in Tidal & Qobuz settings and ZarzSession records.
 *
 * Security invariants:
 * - Session records (containing `session_secret`) are ONLY encrypted with Electron `safeStorage`.
 * - If `safeStorage` is unavailable or throws during encryption, the previously persisted session
 *   is preserved intact (never overwritten with plaintext or wiped) and `lastPersistError` is set.
 * - Writes use atomic `.tmp` + `renameSync` with `0o600` permissions.
 */
export class LosslessConfigStore implements ZarzSessionStorage {
  private readonly filePath: string;
  private readonly crypto: SafeStorageLike;
  private data: LosslessStoreFile;
  private _lastPersistError: string | null = null;
  private readonly errorListeners = new Set<() => void>();

  constructor(options: LosslessStoreOptions) {
    this.filePath = options.filePath;
    this.crypto = options.crypto;
    this.data = this.loadFromDisk();
  }

  get lastPersistError(): string | null {
    return this._lastPersistError;
  }

  get autoVerify(): boolean {
    return this.data.autoVerify;
  }

  get authMode(): LosslessAuthMode {
    return this.data.authMode;
  }

  providerConfig(id: LosslessProviderId): { enabled: boolean; priority: number } {
    const p = this.data.providers[id];
    return { enabled: p.enabled, priority: p.priority };
  }

  onPersistErrorChange(listener: () => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  setAutoVerify(on: boolean): void {
    if (this.data.autoVerify === on) return;
    this.data = { ...this.data, autoVerify: on };
    this.flushToDisk();
  }

  setAuthMode(mode: LosslessAuthMode): void {
    if (this.data.authMode === mode && this.data.authModeChosen) return;
    this.data = { ...this.data, authMode: mode, authModeChosen: true };
    this.flushToDisk();
  }

  setProviderEnabled(id: LosslessProviderId, enabled: boolean): void {
    const current = this.data.providers[id];
    if (current.enabled === enabled) return;
    this.data = {
      ...this.data,
      providers: {
        ...this.data.providers,
        [id]: { ...current, enabled },
      },
    };
    this.flushToDisk();
  }

  setProviderPriority(id: LosslessProviderId, priority: number): void {
    const current = this.data.providers[id];
    if (current.priority === priority) return;
    this.data = {
      ...this.data,
      providers: {
        ...this.data.providers,
        [id]: { ...current, priority },
      },
    };
    this.flushToDisk();
  }

  /** ZarzSessionStorage.read: decrypts sealed record in Main process only. */
  read(key: string): string | null {
    const id = KEY_TO_PROVIDER[key];
    if (!id) return null;
    const sealed = this.data.providers[id].record;
    if (!sealed) return null;
    if (!sealed.sealed) return null; // Never accept unsealed secret blobs.
    if (!this.crypto.isEncryptionAvailable()) return null;
    try {
      return this.crypto.decryptString(Buffer.from(sealed.data, 'base64'));
    } catch {
      return null;
    }
  }

  /** ZarzSessionStorage.write: seals record via OS keychain or preserves previous session on error. */
  write(key: string, value: string | null): void {
    const id = KEY_TO_PROVIDER[key];
    if (!id) return;
    const current = this.data.providers[id];

    if (!value) {
      const nextProvider: LosslessProviderPersisted = { enabled: current.enabled, priority: current.priority };
      this.data = {
        ...this.data,
        providers: { ...this.data.providers, [id]: nextProvider },
      };
      this.setPersistError(null);
      this.flushToDisk();
      return;
    }

    if (!this.crypto.isEncryptionAvailable()) {
      this.setPersistError(`OS secure storage unavailable for '${id}'; previous session preserved`);
      return;
    }

    let encryptedBase64: string;
    try {
      encryptedBase64 = this.crypto.encryptString(value).toString('base64');
    } catch {
      this.setPersistError(`Failed to encrypt session for '${id}'; previous session preserved`);
      return;
    }

    this.data = {
      ...this.data,
      providers: {
        ...this.data.providers,
        [id]: {
          ...current,
          record: { sealed: true, data: encryptedBase64 },
        },
      },
    };
    this.setPersistError(null);
    this.flushToDisk();
  }

  /** True when an encrypted Muzo API key blob is persisted for [configId] (even if keychain temporarily fails). */
  hasMuzoKey(configId: string): boolean {
    const id = configId.trim();
    if (!id) return false;
    const entry = this.data.muzoKeys?.[id];
    return Boolean(entry && entry.sealed === true && entry.data.length > 0);
  }

  /**
   * Decrypts a persisted Muzo API key inside Main process ONLY.
   * Non-clobber: temporary keychain/decryption failures return null without deleting or overwriting disk state.
   */
  readMuzoKey(configId: string): string | null {
    const id = configId.trim();
    if (!id) return null;
    const sealed = this.data.muzoKeys?.[id];
    if (!sealed || sealed.sealed !== true || !sealed.data) return null;
    if (!this.crypto.isEncryptionAvailable()) return null;
    try {
      const decrypted = this.crypto.decryptString(Buffer.from(sealed.data, 'base64')).trim();
      return decrypted || null;
    } catch {
      return null;
    }
  }

  /** Renderer-safe Muzo key status snapshot containing ZERO raw secret material. */
  getMuzoKeyStatus(configId: string, cooldownUntilMs = 0): MuzoKeyStatus {
    const hasKey = this.hasMuzoKey(configId);
    const decrypted = hasKey ? this.readMuzoKey(configId) : null;
    return {
      hasKey,
      maskedHint: decrypted ? maskMuzoKeyHint(decrypted) : null,
      cooldownUntilMs: Number.isFinite(cooldownUntilMs) && cooldownUntilMs > 0 ? cooldownUntilMs : 0,
      lastPersistError: this._lastPersistError,
    };
  }

  /**
   * Encrypts and atomically persists a Muzo personal API key via `safeStorage`.
   * Fail-closed & non-clobber: refuses plaintext storage and preserves any previously stored key on error.
   */
  saveMuzoKey(configId: string, rawKey: string): MuzoKeySaveResult {
    const id = configId.trim();
    if (!id || id.length > 128) {
      return { ok: false, error: 'empty_or_invalid', status: this.getMuzoKeyStatus(id) };
    }
    const validation = validateMuzoApiKey(rawKey);
    if (!validation.ok) {
      return { ok: false, error: validation.error, status: this.getMuzoKeyStatus(id) };
    }
    if (!this.crypto.isEncryptionAvailable()) {
      this.setPersistError('OS secure storage unavailable for Muzo API key; existing key preserved');
      return { ok: false, error: 'storage_unavailable', status: this.getMuzoKeyStatus(id) };
    }
    let encryptedBase64: string;
    try {
      encryptedBase64 = this.crypto.encryptString(validation.key).toString('base64');
    } catch {
      this.setPersistError('Failed to encrypt Muzo API key; existing key preserved');
      return { ok: false, error: 'encrypt_failed', status: this.getMuzoKeyStatus(id) };
    }

    const nextData: LosslessStoreFile = {
      ...this.data,
      muzoKeys: {
        ...(this.data.muzoKeys ?? {}),
        [id]: { sealed: true, data: encryptedBase64 },
      },
    };
    if (!this.writeDataToDisk(nextData)) {
      return { ok: false, error: 'write_failed', status: this.getMuzoKeyStatus(id) };
    }
    this.data = nextData;
    this.setPersistError(null);
    return { ok: true, status: this.getMuzoKeyStatus(id) };
  }

  /** Removes a stored Muzo API key for [configId]; preserves existing state if disk write fails. */
  deleteMuzoKey(configId: string): boolean {
    const id = configId.trim();
    if (!id || !this.data.muzoKeys?.[id]) return true;
    const { muzoKeys, ...rest } = this.data;
    const nextMuzoKeys = { ...muzoKeys };
    delete nextMuzoKeys[id];
    const nextData: LosslessStoreFile = {
      ...rest,
      ...(Object.keys(nextMuzoKeys).length > 0 ? { muzoKeys: nextMuzoKeys } : {}),
    };
    if (!this.writeDataToDisk(nextData)) {
      return false;
    }
    this.data = nextData;
    this.setPersistError(null);
    return true;
  }

  private setPersistError(message: string | null): void {
    if (this._lastPersistError === message) return;
    this._lastPersistError = message;
    for (const listener of this.errorListeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private loadFromDisk(): LosslessStoreFile {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      return normalizeFile(raw);
    } catch {
      return defaultFile();
    }
  }

  private flushToDisk(): void {
    this.writeDataToDisk(this.data);
  }

  private writeDataToDisk(nextData: LosslessStoreFile): boolean {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(nextData, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
      return true;
    } catch {
      this.setPersistError('Failed to write lossless settings file to disk');
      return false;
    }
  }
}
