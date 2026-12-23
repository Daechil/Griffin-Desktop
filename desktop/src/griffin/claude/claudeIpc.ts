import { app, type BrowserWindow, ipcMain, net, safeStorage } from 'electron';
import { join } from 'node:path';
import { ClaudeLyricsCache } from './claudeCache';
import { ClaudeDiagnosticsLog, reconstructDiagnosticsEntry } from './claudeDiagnostics';
import {
  ClaudeProxy,
  MAX_API_KEY_CHARS,
  MAX_META_TEXT_CHARS,
  defaultModelForProvider,
  isAllowedGeminiModel,
  normalizeClaudeModel,
  normalizeModelForProvider,
  parseRequestProvider,
  resolveWidenWhenMissing,
  validateActiveConfig,
  validateBackgroundRequest,
  validateExplainSongRequest,
  validateFuriganaRequest,
  validateNativeNameRequest,
  validateReadingRequest,
  validateTranslateRequest,
} from './claudeProxy';
import { ClaudeKeyStore, type ClaudeStatus, type DualAiStatus, type ProviderKeyStatus } from './claudeStore';
import { CLAUDE_HAIKU, ClaudeUsageTracker } from './claudeUsage';

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

let store: ClaudeKeyStore | null = null;
let usage: ClaudeUsageTracker | null = null;
let diagnostics: ClaudeDiagnosticsLog | null = null;
let cache: ClaudeLyricsCache | null = null;
let proxy: ClaudeProxy | null = null;
let registered = false;

const CHANNELS = [
  'griffin-claude:get-status',
  'griffin-claude:get-dual-status',
  'griffin-claude:set-enabled',
  'griffin-claude:set-active-config',
  'griffin-claude:set-api-key',
  'griffin-claude:clear-api-key',
  'griffin-claude:clear-key-rejection',
  'griffin-claude:get-usage',
  'griffin-claude:set-monthly-limit',
  'griffin-claude:set-gemini-free-tier',
  'griffin-claude:reset-usage',
  'griffin-claude:get-diagnostics',
  'griffin-claude:clear-diagnostics',
  'griffin-claude:get-cache-stats',
  'griffin-claude:clear-cache',
  'griffin-claude:translate',
  'griffin-claude:reading',
  'griffin-claude:furigana',
  'griffin-claude:ensure-background',
  'griffin-claude:get-stored-background',
  'griffin-claude:explain-song',
  'griffin-claude:native-name',
] as const;

/** Fixed unauthenticated status returned before touching ClaudeKeyStore or decrypting secrets (P2-1). */
const UNAUTHORIZED_STATUS: Readonly<ClaudeStatus> = Object.freeze({
  hasKey: false,
  keyRejected: false,
  modelGone: false,
  persistError: null,
});

const UNAUTHORIZED_PROVIDER_STATUS: Readonly<ProviderKeyStatus> = Object.freeze({
  hasKey: false,
  keyRejected: false,
  modelGone: false,
  persistError: null,
  keyTail: null,
});

function unauthorizedDualStatus(): DualAiStatus {
  return {
    claude: { ...UNAUTHORIZED_PROVIDER_STATUS },
    gemini: { ...UNAUTHORIZED_PROVIDER_STATUS },
  };
}

function isClearScope(value: unknown): value is 'all' | 'cache' | 'kept' | 'meanings' | 'backgrounds' {
  return value === 'all' || value === 'cache' || value === 'kept' || value === 'meanings' || value === 'backgrounds';
}

/** Registers `griffin-claude:*` IPC handlers backed by the Main-process AI security proxy (Claude & Gemini). */
export function serveClaude(_getWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  if (registered) return;
  registered = true;

  const userData = app.getPath('userData');
  const cacheRoot = join(userData, 'lyrics-cache');

  store = new ClaudeKeyStore({
    filePath: join(userData, 'griffin-claude.json'),
    crypto: safeStorage,
  });
  usage = new ClaudeUsageTracker({
    filePath: join(userData, 'griffin-claude-usage.json'),
  });
  diagnostics = new ClaudeDiagnosticsLog(join(cacheRoot, 'claude_diagnostics_v1.json'));
  cache = new ClaudeLyricsCache(cacheRoot);
  proxy = new ClaudeProxy({
    store,
    usage,
    diagnostics,
    cache,
    fetchImpl: (input, init) => net.fetch(input, init),
  });

  ipcMain.handle('griffin-claude:get-status', (event, provider?: unknown, model?: unknown) => {
    if (!fromPage(event) || !store) return { ...UNAUTHORIZED_STATUS };
    const resolved = parseRequestProvider(provider);
    if (!resolved) return { ...UNAUTHORIZED_STATUS };
    const safeModel =
      model === undefined || model === null
        ? undefined
        : normalizeModelForProvider(resolved, model) ?? undefined;
    return store.getStatus(resolved, safeModel);
  });

  ipcMain.handle('griffin-claude:get-dual-status', (event) => {
    if (!fromPage(event) || !store) return unauthorizedDualStatus();
    return store.getDualStatus();
  });

  ipcMain.handle('griffin-claude:set-enabled', (event, enabled: unknown) => {
    if (!fromPage(event) || !proxy || typeof enabled !== 'boolean') return false;
    proxy.setEnabled(enabled);
    return proxy.isEnabled();
  });

  ipcMain.handle('griffin-claude:set-active-config', (event, config: unknown) => {
    if (!fromPage(event) || !proxy) return null;
    const valid = validateActiveConfig(config);
    if (!valid) return null;
    return proxy.setActiveConfig(valid);
  });

  ipcMain.handle('griffin-claude:set-api-key', (event, rawKey: unknown, provider?: unknown) => {
    if (!fromPage(event) || !store) {
      return { ok: false, error: 'unauthorized' as const, status: { ...UNAUTHORIZED_STATUS } };
    }
    const resolved = parseRequestProvider(provider);
    if (!resolved) {
      return { ok: false, error: 'empty_or_invalid' as const, status: { ...UNAUTHORIZED_STATUS } };
    }
    if (typeof rawKey !== 'string') {
      return { ok: false, error: 'empty_or_invalid' as const, status: store.getStatus(resolved) };
    }
    if (rawKey.length > MAX_API_KEY_CHARS) {
      return { ok: false, error: 'too_long' as const, status: store.getStatus(resolved) };
    }
    return store.saveApiKey(rawKey, resolved);
  });

  ipcMain.handle('griffin-claude:clear-api-key', (event, provider?: unknown) => {
    if (!fromPage(event) || !store) return null;
    const resolved = parseRequestProvider(provider);
    if (!resolved) return null;
    store.clearApiKey(resolved);
    return store.getStatus(resolved);
  });

  ipcMain.handle('griffin-claude:clear-key-rejection', (event, provider?: unknown) => {
    if (!fromPage(event) || !store) return null;
    const resolved = parseRequestProvider(provider);
    if (!resolved) return null;
    store.clearKeyRejection(resolved);
    return store.getStatus(resolved);
  });

  ipcMain.handle('griffin-claude:get-usage', (event) => (fromPage(event) && usage ? usage.snapshot() : null));

  ipcMain.handle('griffin-claude:set-monthly-limit', (event, limitUsd: unknown) => {
    if (
      !fromPage(event) ||
      !usage ||
      typeof limitUsd !== 'number' ||
      !Number.isFinite(limitUsd) ||
      limitUsd < 0 ||
      limitUsd > 10_000
    ) {
      return null;
    }
    usage.setMonthlyLimitUsd(limitUsd);
    return usage.snapshot();
  });

  ipcMain.handle('griffin-claude:set-gemini-free-tier', (event, freeTier: unknown) => {
    if (!fromPage(event) || !usage || typeof freeTier !== 'boolean') {
      return null;
    }
    usage.setGeminiFreeTier(freeTier);
    return usage.snapshot();
  });

  ipcMain.handle('griffin-claude:reset-usage', (event, provider?: unknown) => {
    if (!fromPage(event) || !usage) return null;
    if (provider !== 'claude' && provider !== 'gemini') return null;
    usage.resetCurrentMonth(provider);
    return usage.snapshot();
  });

  ipcMain.handle('griffin-claude:get-diagnostics', (event) => {
    if (!fromPage(event) || !diagnostics) return [];
    return diagnostics
      .list()
      .map((entry) => reconstructDiagnosticsEntry(entry))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  });

  ipcMain.handle('griffin-claude:clear-diagnostics', (event) => {
    if (fromPage(event) && diagnostics) diagnostics.clear();
  });

  ipcMain.handle('griffin-claude:get-cache-stats', (event) =>
    fromPage(event) && cache ? cache.getStats() : null,
  );

  ipcMain.handle('griffin-claude:clear-cache', (event, scope: unknown) => {
    if (!fromPage(event) || !cache || !isClearScope(scope)) return { files: 0, bytes: 0 };
    return cache.clear(scope);
  });

  ipcMain.handle('griffin-claude:translate', (event, req: unknown) => {
    if (!fromPage(event) || !proxy) {
      return { ok: false, failure: 'BAD_REQUEST' };
    }
    const valid = validateTranslateRequest(req);
    if (!valid) return { ok: false, failure: 'BAD_REQUEST' };
    return proxy.translate(valid);
  });

  ipcMain.handle('griffin-claude:reading', (event, req: unknown) => {
    if (!fromPage(event) || !proxy) {
      return { ok: false, failure: 'BAD_REQUEST' };
    }
    const valid = validateReadingRequest(req);
    if (!valid) return { ok: false, failure: 'BAD_REQUEST' };
    return proxy.reading(valid);
  });

  ipcMain.handle('griffin-claude:furigana', (event, req: unknown) => {
    if (!fromPage(event) || !proxy) {
      return { ok: false, failure: 'BAD_REQUEST' };
    }
    const valid = validateFuriganaRequest(req);
    if (!valid) return { ok: false, failure: 'BAD_REQUEST' };
    return proxy.furigana(valid);
  });

  ipcMain.handle('griffin-claude:ensure-background', (event, req: unknown) => {
    if (!fromPage(event) || !proxy) return null;
    const valid = validateBackgroundRequest(req);
    if (!valid) return null;
    return proxy.ensureBackground(valid);
  });

  ipcMain.handle(
    'griffin-claude:get-stored-background',
    (
      event,
      title: unknown,
      artist: unknown,
      targetLanguage?: unknown,
      model?: unknown,
      widenWhenMissing?: unknown,
      album?: unknown,
      provider?: unknown,
    ) => {
      if (
        !fromPage(event) ||
        !proxy ||
        typeof title !== 'string' ||
        title.length > MAX_META_TEXT_CHARS ||
        typeof artist !== 'string' ||
        artist.length > MAX_META_TEXT_CHARS
      ) {
        return null;
      }
      if (widenWhenMissing !== undefined && typeof widenWhenMissing !== 'boolean') {
        return null;
      }
      if (album !== undefined && album !== null && (typeof album !== 'string' || album.length > MAX_META_TEXT_CHARS)) {
        return null;
      }
      const resolvedProvider = provider !== undefined ? parseRequestProvider(provider) : null;
      if (provider !== undefined && !resolvedProvider) return null;

      const safeTarget =
        typeof targetLanguage === 'string' && targetLanguage.trim().length > 0 && targetLanguage.trim().length <= 32
          ? targetLanguage.trim()
          : 'en';

      // P2-07: When provider is specified and model is omitted, default to that provider's default model;
      // when an explicit model does not match the specified provider (or is disallowed), reject before lookup.
      let safeModel: ReturnType<typeof defaultModelForProvider>;
      if (resolvedProvider) {
        if (model === undefined || model === null) {
          safeModel = defaultModelForProvider(resolvedProvider);
        } else {
          const normalized = normalizeModelForProvider(resolvedProvider, model);
          if (!normalized) return null;
          safeModel = normalized;
        }
      } else {
        if (model === undefined || model === null) {
          safeModel = CLAUDE_HAIKU;
        } else {
          const normalized = normalizeClaudeModel(model) ?? (isAllowedGeminiModel(model) ? model : null);
          if (!normalized) return null;
          safeModel = normalized;
        }
      }

      const safeWiden = resolveWidenWhenMissing(widenWhenMissing);
      const safeAlbum = typeof album === 'string' ? album : null;
      return proxy.getStoredBackground(
        title,
        artist,
        safeTarget,
        safeModel,
        safeWiden,
        safeAlbum,
        resolvedProvider ?? undefined,
      );
    },
  );

  ipcMain.handle('griffin-claude:explain-song', (event, req: unknown) => {
    if (!fromPage(event) || !proxy) {
      return { kind: 'unavailable', failure: 'BAD_REQUEST' };
    }
    const valid = validateExplainSongRequest(req);
    if (!valid) return { kind: 'unavailable', failure: 'BAD_REQUEST' };
    return proxy.explainSong(valid);
  });

  ipcMain.handle('griffin-claude:native-name', (event, req: unknown) => {
    if (!fromPage(event) || !proxy) {
      return { kind: 'unavailable', retryLater: true };
    }
    const valid = validateNativeNameRequest(req);
    if (!valid) return { kind: 'unavailable', retryLater: false };
    return proxy.nativeName(valid);
  });
}

/** Flushes AI usage state and releases IPC handlers on `before-quit`. */
export function disposeClaude(): void {
  usage?.flush();
  if (registered) {
    for (const channel of CHANNELS) ipcMain.removeHandler(channel);
    registered = false;
  }
  store = null;
  usage = null;
  diagnostics = null;
  cache = null;
  proxy = null;
}
