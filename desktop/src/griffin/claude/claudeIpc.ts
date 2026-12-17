import { app, type BrowserWindow, ipcMain, net, safeStorage } from 'electron';
import { join } from 'node:path';
import { ClaudeLyricsCache } from './claudeCache';
import { ClaudeDiagnosticsLog } from './claudeDiagnostics';
import {
  ClaudeProxy,
  type ClaudeBackgroundRequest,
  type ClaudeExplainSongRequest,
  type ClaudeFuriganaRequest,
  type ClaudeNativeNameRequest,
  type ClaudeReadingRequest,
  type ClaudeTranslateRequest,
} from './claudeProxy';
import { ClaudeKeyStore } from './claudeStore';
import { ClaudeUsageTracker } from './claudeUsage';

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

let store: ClaudeKeyStore | null = null;
let usage: ClaudeUsageTracker | null = null;
let diagnostics: ClaudeDiagnosticsLog | null = null;
let cache: ClaudeLyricsCache | null = null;
let proxy: ClaudeProxy | null = null;
let registered = false;

const CHANNELS = [
  'griffin-claude:get-status',
  'griffin-claude:set-api-key',
  'griffin-claude:clear-api-key',
  'griffin-claude:clear-key-rejection',
  'griffin-claude:get-usage',
  'griffin-claude:set-monthly-limit',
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

function isClearScope(value: unknown): value is 'all' | 'cache' | 'kept' | 'meanings' | 'backgrounds' {
  return value === 'all' || value === 'cache' || value === 'kept' || value === 'meanings' || value === 'backgrounds';
}

/** Registers `griffin-claude:*` IPC handlers backed by the Main-process Claude security proxy. */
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

  ipcMain.handle('griffin-claude:get-status', (event) => (fromPage(event) && store ? store.getStatus() : null));

  ipcMain.handle('griffin-claude:set-api-key', (event, rawKey: unknown) => {
    if (!fromPage(event) || !store || typeof rawKey !== 'string') return null;
    const ok = store.setApiKey(rawKey);
    return { ok, status: store.getStatus() };
  });

  ipcMain.handle('griffin-claude:clear-api-key', (event) => {
    if (!fromPage(event) || !store) return null;
    store.clearApiKey();
    return store.getStatus();
  });

  ipcMain.handle('griffin-claude:clear-key-rejection', (event) => {
    if (!fromPage(event) || !store) return null;
    store.clearKeyRejection();
    return store.getStatus();
  });

  ipcMain.handle('griffin-claude:get-usage', (event) => (fromPage(event) && usage ? usage.snapshot() : null));

  ipcMain.handle('griffin-claude:set-monthly-limit', (event, limitUsd: unknown) => {
    if (!fromPage(event) || !usage || typeof limitUsd !== 'number') return null;
    usage.setMonthlyLimitUsd(limitUsd);
    return usage.snapshot();
  });

  ipcMain.handle('griffin-claude:reset-usage', (event) => {
    if (!fromPage(event) || !usage) return null;
    usage.resetCurrentMonth();
    return usage.snapshot();
  });

  ipcMain.handle('griffin-claude:get-diagnostics', (event) =>
    fromPage(event) && diagnostics ? diagnostics.list() : [],
  );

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
    if (!fromPage(event) || !proxy || !req || typeof req !== 'object') {
      return { ok: false, failure: 'BAD_REQUEST' };
    }
    return proxy.translate(req as ClaudeTranslateRequest);
  });

  ipcMain.handle('griffin-claude:reading', (event, req: unknown) => {
    if (!fromPage(event) || !proxy || !req || typeof req !== 'object') {
      return { ok: false, failure: 'BAD_REQUEST' };
    }
    return proxy.reading(req as ClaudeReadingRequest);
  });

  ipcMain.handle('griffin-claude:furigana', (event, req: unknown) => {
    if (!fromPage(event) || !proxy || !req || typeof req !== 'object') {
      return { ok: false, failure: 'BAD_REQUEST' };
    }
    return proxy.furigana(req as ClaudeFuriganaRequest);
  });

  ipcMain.handle('griffin-claude:ensure-background', (event, req: unknown) => {
    if (!fromPage(event) || !proxy || !req || typeof req !== 'object') return null;
    return proxy.ensureBackground(req as ClaudeBackgroundRequest);
  });

  ipcMain.handle('griffin-claude:get-stored-background', (event, title: unknown, artist: unknown) => {
    if (!fromPage(event) || !proxy || typeof title !== 'string' || typeof artist !== 'string') return null;
    return proxy.getStoredBackground(title, artist);
  });

  ipcMain.handle('griffin-claude:explain-song', (event, req: unknown) => {
    if (!fromPage(event) || !proxy || !req || typeof req !== 'object') {
      return { kind: 'unavailable', failure: 'BAD_REQUEST' };
    }
    return proxy.explainSong(req as ClaudeExplainSongRequest);
  });

  ipcMain.handle('griffin-claude:native-name', (event, req: unknown) => {
    if (!fromPage(event) || !proxy || !req || typeof req !== 'object') {
      return { kind: 'unavailable', retryLater: true };
    }
    return proxy.nativeName(req as ClaudeNativeNameRequest);
  });
}

/** Flushes Claude usage state and releases IPC handlers on `before-quit`. */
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
