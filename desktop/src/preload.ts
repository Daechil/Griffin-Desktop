import { contextBridge, ipcRenderer } from 'electron';
import {
  BRIDGE_CHANNEL,
  errorResponse,
  isBridgeRequest,
  type BridgeEvent,
  type BridgeEventMessage,
} from '@bitchord/shared/bridge';

/**
 * The desktop app's half of the bridge's relay transport, the one the
 * Firefox extension's content script (extension/entrypoints/relay.content.ts)
 * provides: the page's window messages go to the main process over IPC, and
 * the answers and pushes come back as window messages. The page's own code
 * (detectExtension, relayBridge) is unchanged.
 *
 * It runs in an isolated world, so the page can't reach ipcRenderer.
 */

/**
 * Tells the site it's the desktop app (app/src/config.ts), so it doesn't
 * ask for the extension, and gives its Settings page the app's own settings
 * (app/src/desktop.ts).
 */
contextBridge.exposeInMainWorld('bitchordDesktop', {
  platform: process.platform,
  settings: {
    get: () => ipcRenderer.invoke('bitchord-desktop:settings'),
    set: (change: unknown) => ipcRenderer.invoke('bitchord-desktop:set-settings', change),
  },
  paths: {
    root: () => ipcRenderer.invoke('bitchord-app:get-root'),
  },
  downloads: {
    save: (name: string, extension: string, bytes: Uint8Array) =>
      ipcRenderer.invoke('bitchord-downloads:save', name, extension, bytes),
    saveLyrics: (name: string, extension: string, content: string) =>
      ipcRenderer.invoke('bitchord-downloads:save-lyrics', name, extension, content),
    readLyrics: (path: string) => ipcRenderer.invoke('bitchord-downloads:read-lyrics', path),
    saveAnimatedArt: (name: string, extension: string, bytes: Uint8Array) =>
      ipcRenderer.invoke('bitchord-downloads:save-animated-art', name, extension, bytes),
    findAnimatedArt: (query: { songPath?: string | null; title?: string | null; artist?: string | null; album?: string | null }) =>
      ipcRenderer.invoke('bitchord-downloads:find-animated-art', query),
    exists: (path: string) => ipcRenderer.invoke('bitchord-downloads:exists', path),
    list: () => ipcRenderer.invoke('bitchord-downloads:list'),
    remove: (path: string) => ipcRenderer.invoke('bitchord-downloads:remove', path),
    reveal: (path: string | null) => ipcRenderer.invoke('bitchord-downloads:reveal', path),
  },
  config: {
    get: () => ipcRenderer.invoke('bitchord-config:get'),
    hadFile: () => ipcRenderer.invoke('bitchord-config:had-file'), // GRIFFIN: first-run guide
    set: (patch: unknown) => ipcRenderer.invoke('bitchord-config:set', patch),
  },
  playback: {
    get: () => ipcRenderer.invoke('bitchord-playback:get'),
    set: (state: unknown) => ipcRenderer.invoke('bitchord-playback:set', state),
    saveNow: (state: unknown) => ipcRenderer.send('bitchord-playback:save-now', state),
    updateThumbar: (state: {
      hasTrack: boolean;
      playing: boolean;
      hasNext: boolean;
      shuffle: boolean;
      repeat: 'off' | 'all' | 'one';
    }) => ipcRenderer.send('bitchord-playback:thumbar', state),
    onThumbarAction: (callback: (action: 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat') => void) => {
      const handler = (_event: unknown, action: 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat') =>
        callback(action);
      ipcRenderer.on('bitchord-playback:thumbar-action', handler);
      return () => ipcRenderer.removeListener('bitchord-playback:thumbar-action', handler);
    },
    updateTray: (state: {
      hasTrack: boolean;
      playing: boolean;
      hasNext: boolean;
      shuffle: boolean;
      repeat: 'off' | 'all' | 'one';
      muted: boolean;
      canRate: boolean;
      canRadio?: boolean;
      radioActive?: boolean;
      liked: boolean;
      title: string | null;
      artist: string | null;
      artworkUrl: string | null;
    }) => ipcRenderer.send('bitchord-playback:tray', state),
    onTrayAction: (
      callback: (
        action:
          | 'togglePlay'
          | 'previous'
          | 'next'
          | 'toggleShuffle'
          | 'cycleRepeat'
          | 'repeatOff'
          | 'repeatAll'
          | 'repeatOne'
          | 'toggleMute'
          | 'toggleLike'
          | 'startRadio'
          | 'openArtist'
          | 'openSong',
      ) => void,
    ) => {
      const handler = (
        _event: unknown,
        action:
          | 'togglePlay'
          | 'previous'
          | 'next'
          | 'toggleShuffle'
          | 'cycleRepeat'
          | 'repeatOff'
          | 'repeatAll'
          | 'repeatOne'
          | 'toggleMute'
          | 'toggleLike'
          | 'startRadio'
          | 'openArtist'
          | 'openSong',
      ) => callback(action);
      ipcRenderer.on('bitchord-playback:tray-action', handler);
      return () => ipcRenderer.removeListener('bitchord-playback:tray-action', handler);
    },
    onTrayRpc: (
      callback: (request: { id: number; type: 'getPlaylists' } | { id: number; type: 'addToPlaylist'; playlistId: string }) => void,
    ) => {
      const handler = (
        _event: unknown,
        request: { id: number; type: 'getPlaylists' } | { id: number; type: 'addToPlaylist'; playlistId: string },
      ) => callback(request);
      ipcRenderer.on('bitchord-playback:tray-rpc', handler);
      return () => ipcRenderer.removeListener('bitchord-playback:tray-rpc', handler);
    },
    sendTrayRpcResult: (result: {
      id: number;
      ok: boolean;
      playlists?: { playlistId: string; title: string }[];
      error?: string;
    }) => ipcRenderer.send('bitchord-playback:tray-rpc-result', result),
  },
  connect: {
    snapshot: () => ipcRenderer.invoke('bitchord-connect:snapshot'),
    set: (change: unknown) => ipcRenderer.invoke('bitchord-connect:set', change),
    pair: (id: string) => ipcRenderer.invoke('bitchord-connect:pair', id),
    cancelPairing: () => ipcRenderer.invoke('bitchord-connect:cancel-pairing'),
    forget: (id: string) => ipcRenderer.invoke('bitchord-connect:forget', id),
    rescan: () => ipcRenderer.invoke('bitchord-connect:rescan'),
    send: (id: string, message: unknown) => ipcRenderer.invoke('bitchord-connect:send', id, message),
    onEvent: (callback: (event: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('bitchord-connect:event', handler);
      return () => ipcRenderer.removeListener('bitchord-connect:event', handler);
    },
  },
  updates: {
    snapshot: () => ipcRenderer.invoke('bitchord-update:snapshot'),
    check: () => ipcRenderer.invoke('bitchord-update:check'),
    download: () => ipcRenderer.invoke('bitchord-update:download'),
    cancel: () => ipcRenderer.invoke('bitchord-update:cancel'),
    install: () => ipcRenderer.invoke('bitchord-update:install'),
    openRelease: () => ipcRenderer.invoke('bitchord-update:open-release'),
    onChange: (callback: (snapshot: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('bitchord-update:event', handler);
      return () => ipcRenderer.removeListener('bitchord-update:event', handler);
    },
  },
  // GRIFFIN: built-in Tidal & Qobuz lossless engine bridge (secrets stay strictly in Main).
  griffinLossless: {
    snapshot: () => ipcRenderer.invoke('griffin-lossless:snapshot'),
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('griffin-lossless:set-enabled', id, enabled),
    setAutoVerify: (on: boolean) => ipcRenderer.invoke('griffin-lossless:set-auto-verify', on),
    setAuthMode: (mode: string) => ipcRenderer.invoke('griffin-lossless:set-auth-mode', mode),
    verify: (id: string) => ipcRenderer.invoke('griffin-lossless:verify', id),
    verifyAll: () => ipcRenderer.invoke('griffin-lossless:verify-all'),
    retryVerify: () => ipcRenderer.invoke('griffin-lossless:retry-verify'),
    cancelVerify: () => ipcRenderer.invoke('griffin-lossless:cancel-verify'),
    reopenBrowser: () => ipcRenderer.invoke('griffin-lossless:reopen-browser'),
    copyRelayUrl: () => ipcRenderer.invoke('griffin-lossless:copy-relay-url'),
    renewNow: (id: string) => ipcRenderer.invoke('griffin-lossless:renew-now', id),
    notifyWindowFocus: () => ipcRenderer.invoke('griffin-lossless:window-focus'),
    search: (id: string, query: string, limit?: number, opts?: { foreground?: boolean }) =>
      ipcRenderer.invoke('griffin-lossless:search', id, query, limit, opts),
    stream: (id: string, trackId: string, opts?: { foreground?: boolean }) =>
      ipcRenderer.invoke('griffin-lossless:stream', id, trackId, opts),
    muzoKeyStatus: (configId: string) => ipcRenderer.invoke('griffin-lossless:muzo-key-status', configId),
    muzoSetKey: (configId: string, apiKey: string) => ipcRenderer.invoke('griffin-lossless:muzo-set-key', configId, apiKey),
    muzoDeleteKey: (configId: string) => ipcRenderer.invoke('griffin-lossless:muzo-delete-key', configId),
    muzoTestKey: (configId: string, opts?: { apiKey?: string }) =>
      ipcRenderer.invoke('griffin-lossless:muzo-test-key', configId, opts),
    muzoResolveStream: (
      configId: string,
      videoId: string,
      opts?: { expectedDurationSec?: number | null; lengthSlackSec?: number },
    ) => ipcRenderer.invoke('griffin-lossless:muzo-resolve-stream', configId, videoId, opts),
    onChange: (callback: (snapshot: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('griffin-lossless:change', handler);
      return () => ipcRenderer.removeListener('griffin-lossless:change', handler);
    },
    onNotice: (callback: (notice: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('griffin-lossless:notice', handler);
      return () => ipcRenderer.removeListener('griffin-lossless:notice', handler);
    },
  },
  // GRIFFIN: Main-process AI lyrics security proxy bridge (Claude & Gemini; raw API keys never leave Main).
  griffinClaude: {
    getStatus: (provider?: string, model?: string) => ipcRenderer.invoke('griffin-claude:get-status', provider, model),
    getDualStatus: () => ipcRenderer.invoke('griffin-claude:get-dual-status'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('griffin-claude:set-enabled', enabled),
    setActiveConfig: (config: unknown) => ipcRenderer.invoke('griffin-claude:set-active-config', config),
    setApiKey: (apiKey: string, provider?: string) => ipcRenderer.invoke('griffin-claude:set-api-key', apiKey, provider),
    clearApiKey: (provider?: string) => ipcRenderer.invoke('griffin-claude:clear-api-key', provider),
    clearKeyRejection: (provider?: string) => ipcRenderer.invoke('griffin-claude:clear-key-rejection', provider),
    getUsage: () => ipcRenderer.invoke('griffin-claude:get-usage'),
    setMonthlyLimit: (limitUsd: number) => ipcRenderer.invoke('griffin-claude:set-monthly-limit', limitUsd),
    setGeminiFreeTier: (freeTier: boolean) => ipcRenderer.invoke('griffin-claude:set-gemini-free-tier', freeTier),
    resetUsage: (provider: string) => ipcRenderer.invoke('griffin-claude:reset-usage', provider),
    getDiagnostics: () => ipcRenderer.invoke('griffin-claude:get-diagnostics'),
    clearDiagnostics: () => ipcRenderer.invoke('griffin-claude:clear-diagnostics'),
    getCacheStats: () => ipcRenderer.invoke('griffin-claude:get-cache-stats'),
    clearCache: (scope: string) => ipcRenderer.invoke('griffin-claude:clear-cache', scope),
    translate: (req: unknown) => ipcRenderer.invoke('griffin-claude:translate', req),
    reading: (req: unknown) => ipcRenderer.invoke('griffin-claude:reading', req),
    furigana: (req: unknown) => ipcRenderer.invoke('griffin-claude:furigana', req),
    ensureBackground: (req: unknown) => ipcRenderer.invoke('griffin-claude:ensure-background', req),
    getStoredBackground: (
      title: string,
      artist: string,
      targetLanguage?: string,
      model?: string,
      widenWhenMissing?: boolean,
      album?: string | null,
      provider?: string,
    ) =>
      ipcRenderer.invoke(
        'griffin-claude:get-stored-background',
        title,
        artist,
        targetLanguage,
        model,
        widenWhenMissing,
        album,
        provider,
      ),
    explainSong: (req: unknown) => ipcRenderer.invoke('griffin-claude:explain-song', req),
    nativeName: (req: unknown) => ipcRenderer.invoke('griffin-claude:native-name', req),
  },
  windowControls: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
  },
  window: {
    state: () => ipcRenderer.invoke('bitchord-window:state'),
    setFullScreen: (on: boolean) => ipcRenderer.invoke('bitchord-window:set-fullscreen', on),
    onStateChange: (callback: (state: { maximized: boolean; fullscreen: boolean }) => void) => {
      const handler = (_event: unknown, value: { maximized: boolean; fullscreen: boolean }) => callback(value);
      ipcRenderer.on('bitchord-desktop:window-state', handler);
      return () => ipcRenderer.removeListener('bitchord-desktop:window-state', handler);
    },
  },
  openExternal: (url: string) => ipcRenderer.send('bitchord-desktop:open-external', url),
  // Bit-Perfect (WASAPI Exclusive) is Windows-only: elsewhere the page sees no bridge and keeps shared output.
  exclusiveAudio: process.platform !== 'win32' ? undefined : {
    supported: () => ipcRenderer.invoke('bitchord-exclusive:supported'),
    capabilities: () => ipcRenderer.invoke('bitchord-exclusive:capabilities'),
    listDevices: () => ipcRenderer.invoke('bitchord-exclusive:devices'),
    state: () => ipcRenderer.invoke('bitchord-exclusive:state'),
    start: (options: unknown) => ipcRenderer.invoke('bitchord-exclusive:start', options),
    pause: () => ipcRenderer.invoke('bitchord-exclusive:pause'),
    resume: () => ipcRenderer.invoke('bitchord-exclusive:resume'),
    seek: (sec: number) => ipcRenderer.invoke('bitchord-exclusive:seek', sec),
    stop: () => ipcRenderer.invoke('bitchord-exclusive:stop'),
    onStateChange: (callback: (state: unknown) => void) => {
      const handler = (_event: unknown, state: unknown) => callback(state);
      ipcRenderer.on('bitchord-exclusive:state', handler);
      return () => ipcRenderer.removeListener('bitchord-exclusive:state', handler);
    },
  },
});

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.origin !== location.origin) return;
  if (!isBridgeRequest(event.data)) return;
  const request = event.data;
  // GRIFFIN (P2-4): propagate request-ID cancellation immediately to Electron main process.
  if (request.method === 'bridge.cancel') {
    ipcRenderer.send('bitchord-bridge:cancel', request);
    return;
  }
  ipcRenderer
    .invoke('bitchord-bridge:call', request)
    .then((response: unknown) => {
      if (response) window.postMessage(response, location.origin);
    })
    .catch((error: unknown) => window.postMessage(errorResponse(request.id, 'internal', String(error)), location.origin));
});

ipcRenderer.on('bitchord-bridge:event', (_event, payload: BridgeEvent) => {
  const message: BridgeEventMessage = { channel: BRIDGE_CHANNEL, direction: 'event', payload };
  window.postMessage(message, location.origin);
});
