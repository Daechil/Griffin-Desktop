import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
  providers: Record<LosslessProviderId, LosslessProviderPersisted>;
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
    authMode: 'external',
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
  const authMode: LosslessAuthMode = obj.authMode === 'in-app' ? 'in-app' : 'external';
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

  return {
    version: 1,
    autoVerify: obj.autoVerify === true,
    authMode,
    providers: {
      tidal: readProvider('tidal', 0),
      qobuz: readProvider('qobuz', 1),
    },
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
    if (this.data.authMode === mode) return;
    this.data = { ...this.data, authMode: mode };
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
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch {
      this.setPersistError('Failed to write lossless settings file to disk');
    }
  }
}
