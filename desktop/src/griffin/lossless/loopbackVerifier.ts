import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { DEFAULT_LOCALE, type Locale } from '@bitchord/shared/i18n';
import { desktopT } from '../../i18n';
import { randomHex } from './zarzProtocol';
import type { LosslessAuthMode } from './losslessStore';

/** Fine-grained progress of the browser-backed Tidal/Qobuz manual verification flow. */
export type LosslessVerifyStage =
  | 'PREPARING'
  | 'WAITING_BROWSER'
  | 'BROWSER_UNREACHABLE'
  | 'POPUP_BLOCKED'
  | 'POPUP_CLOSED'
  | 'TAB_CLOSED'
  | 'BROWSER_DISCONNECTED'
  | 'EXCHANGING';

export class VerificationTimeoutError extends Error {
  constructor(message = 'Verification timed out. Please try again.') {
    super(message);
    this.name = 'VerificationTimeoutError';
  }
}

export class VerificationCancelledError extends Error {
  constructor(message = 'Verification cancelled') {
    super(message);
    this.name = 'VerificationCancelledError';
  }
}

/** The user closed the in-app verification window before finishing the check. */
export class VerificationWindowClosedError extends Error {
  constructor(message = 'Verification window closed') {
    super(message);
    this.name = 'VerificationWindowClosedError';
  }
}

/** The in-app verification window could not be opened or could not load the check. */
export class VerificationWindowLoadError extends Error {
  constructor(message = 'VERIFY_WINDOW_LOAD_FAILED') {
    super(message);
    this.name = 'VerificationWindowLoadError';
  }
}

export const PREFERRED_LOOPBACK_PORT = 47291;
export const MONITOR_POLL_MS = 500;
export const FIRST_LOAD_TIMEOUT_MS = 15_000;
export const TAB_CLOSE_GRACE_MS = 3_000;
export const HEARTBEAT_TIMEOUT_MS = 12_000;
export const VERIFY_TIMEOUT_MS = 180_000;
export const MAX_LOOPBACK_URL_CHARS = 4_096;
export const MAX_LOOPBACK_BODY_BYTES = 4_096;
export const LOOPBACK_BODY_TIMEOUT_MS = 3_000;

export interface InAppWindowHandle {
  close(): void;
}

export interface InAppWindowOptions {
  label: string;
  challengeUrl: string;
  callbackUrl: string;
  attemptNonce: string;
  onGrant: (grant: string) => void;
  onClosed: () => void;
  onError?: (error: Error) => void;
}

export interface LoopbackVerificationOptions {
  label: string;
  fetchChallenge: (callbackUrl: string, signal?: AbortSignal) => Promise<string>;
  completeGrant: (grant: string, signal?: AbortSignal) => Promise<void>;
  openBrowser: (url: string) => Promise<void>;
  openInAppWindow?: (opts: InAppWindowOptions) => InAppWindowHandle;
  authMode?: LosslessAuthMode;
  locale?: Locale;
  onRelayReady?: (relayUrl: string) => void;
  /** The isolated in-app window opened, by choice or because the external browser failed to launch. */
  onInAppWindow?: () => void;
  onStage?: (stage: LosslessVerifyStage) => void;
  signal?: AbortSignal;
  preferredPort?: number;
  verifyTimeoutMs?: number;
  firstLoadTimeoutMs?: number;
  tabCloseGraceMs?: number;
  heartbeatTimeoutMs?: number;
  monitorPollMs?: number;
  bodyTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Allows only HTTPS URLs on trusted verification hosts (`api.zarz.moe` and Cloudflare Turnstile),
 * with no userinfo or non-default port.
 */
export function isAllowedVerifyUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'api.zarz.moe' ||
    host === 'challenges.cloudflare.com' ||
    host.endsWith('.challenges.cloudflare.com')
  );
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function completePageHtml(label: string, ok: boolean, locale: Locale): string {
  const appName = GRIFFIN_BRAND.appName;
  const title = desktopT(locale, 'lossless.pageTitle', { label });
  const text = ok
    ? desktopT(locale, 'lossless.pageDone', { label, appName })
    : desktopT(locale, 'lossless.pageFailed');
  const autoClose = ok ? '<script>setTimeout(function(){try{window.close();}catch(_){}},400);</script>' : '';
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><title>${escapeHtml(title)} · ${escapeHtml(appName)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#f4f4f5;font:15px/1.55 'Pretendard','Malgun Gothic',system-ui,sans-serif}
main{text-align:center;max-width:440px;padding:32px;background:#18181b;border:1px solid rgba(255,255,255,.1);border-radius:16px}
h1{margin:0 0 12px;font-size:20px}p{margin:0;color:#a1a1aa}</style></head><body><main><h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>${autoClose}</main></body></html>`;
}

function verifyPageHtml(label: string, challengeUrl: string, token: string, locale: Locale): string {
  const appName = GRIFFIN_BRAND.appName;
  const title = desktopT(locale, 'lossless.pageTitle', { label });
  const intro = desktopT(locale, 'lossless.pageIntro', { appName });
  const openBtn = desktopT(locale, 'lossless.pageOpenBtn');
  const blocked = desktopT(locale, 'lossless.pageBlocked');
  const popupClosedText = desktopT(locale, 'lossless.pagePopupClosed');
  const doneText = desktopT(locale, 'lossless.pageDone', { label, appName });

  const target = JSON.stringify(challengeUrl);
  const js = (value: string) => JSON.stringify(value);

  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><title>${escapeHtml(title)} · ${escapeHtml(appName)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#f4f4f5;font:15px/1.55 'Pretendard','Malgun Gothic',system-ui,sans-serif}
main{text-align:center;max-width:440px;padding:32px;background:#18181b;border:1px solid rgba(255,255,255,.1);border-radius:16px;box-shadow:0 16px 40px rgba(0,0,0,.45)}
h1{margin:0 0 12px;font-size:20px;font-weight:700}p{margin:0 0 22px;color:#a1a1aa}p.warn{color:#fca5a5}
button{font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:999px;background:#fff;color:#09090b;cursor:pointer}
button:hover{background:#e4e4e7}</style></head><body><main><h1>${escapeHtml(title)}</h1>
<p id="s">${escapeHtml(intro)}</p>
<button id="b">${escapeHtml(openBtn)}</button></main><script>
var s=document.getElementById('s'),b=document.getElementById('b'),w=null,done=false,ticks=0;
function setStatus(txt,warn){ s.textContent=txt; s.className=warn?'warn':''; }
function report(ev){ try{ fetch('/status?t=${token}&event='+ev,{keepalive:true}).catch(function(){}); }catch(_){} }
function openCheck(){
  w=window.open(${target},'zarz','width=520,height=760');
  if(!w){ setStatus(${js(blocked)},true); report('popup_blocked'); }
  else { setStatus(${js(intro)},false); report('popup_opened'); }
}
b.onclick=openCheck; openCheck();
setInterval(function(){
  if(done) return;
  ticks++;
  if(ticks%6===0){ fetch('/ping?t=${token}').catch(function(){}); }
  if(w&&w.closed){
    w=null;
    setStatus(${js(popupClosedText)},true);
    report('popup_closed');
  }
},500);
window.addEventListener('pagehide',function(){
  if(!done&&navigator.sendBeacon){ navigator.sendBeacon('/status?t=${token}&event=tab_closed'); }
});
window.addEventListener('message',function(e){
  if(done||!w||e.source!==w||e.origin!=='https://api.zarz.moe'||!e.data||e.data.type!=='zarz_grant'||typeof e.data.grant!=='string'||e.data.grant.indexOf('gr_')!==0)return;
  done=true; b.hidden=true;
  try{ if(w&&!w.closed) w.close(); }catch(_){}
  fetch('/grant?t=${token}&grant='+encodeURIComponent(e.data.grant),{method:'POST'}).then(function(){
    setStatus(${js(doneText)},false);
    setTimeout(function(){ try{ window.close(); }catch(_){} },400);
  });
});
</script></body></html>`;
}

function listenOnPort(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr) return reject(new Error('Loopback server address unavailable'));
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function configureServerTimeouts(server: Server): void {
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
}

/**
 * Creates a `127.0.0.1` HTTP server bound to [preferredPort] (2 attempts, 100ms apart),
 * falling back to an ephemeral port (`0`) when busy.
 */
export async function createLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  preferredPort: number = PREFERRED_LOOPBACK_PORT,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ server: Server; port: number }> {
  if (preferredPort > 0) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const server = http.createServer(handler);
      configureServerTimeouts(server);
      try {
        const port = await listenOnPort(server, preferredPort);
        return { server, port };
      } catch (err) {
        server.close();
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EADDRINUSE' && code !== 'EACCES') throw err;
        if (attempt === 0) await sleep(100);
      }
    }
  }
  const fallback = http.createServer(handler);
  configureServerTimeouts(fallback);
  const port = await listenOnPort(fallback, 0);
  return { server: fallback, port };
}

function drainBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; status: 408 | 413 }> {
  return new Promise((resolve) => {
    const rawLen = req.headers['content-length'];
    if (rawLen !== undefined) {
      const parsedLen = Number(rawLen);
      if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
        resolve({ ok: false, status: 413 });
        return;
      }
      if (parsedLen === 0 && !req.headers['transfer-encoding']) {
        resolve({ ok: true });
        return;
      }
    } else if (!req.headers['transfer-encoding'] && (req.method === 'GET' || req.method === 'HEAD')) {
      resolve({ ok: true });
      return;
    }

    let total = 0;
    let settled = false;
    const finish = (result: { ok: true } | { ok: false; status: 408 | 413 }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onEnd);
      resolve(result);
    };
    const timer = setTimeout(() => {
      req.pause();
      finish({ ok: false, status: 408 });
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string) => {
      total += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        finish({ ok: false, status: 413 });
      }
    };
    const onEnd = () => finish({ ok: true });

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onEnd);
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new VerificationCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(new VerificationCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

/**
 * Runs a user-driven manual Turnstile verification in an isolated manual BrowserWindow
 * (`authMode === 'in-app'`, or when the external browser fails to launch) or via the local
 * loopback relay in the external browser. The window and the loopback server never outlive this call.
 * Never automates, spoofs, or injects into Turnstile.
 */
export async function runLoopbackVerification(
  options: LoopbackVerificationOptions,
): Promise<{ silent: boolean }> {
  const {
    label,
    fetchChallenge,
    completeGrant,
    openBrowser,
    openInAppWindow,
    authMode = 'external',
    locale = DEFAULT_LOCALE,
    onRelayReady,
    onInAppWindow,
    onStage,
    signal,
    preferredPort = PREFERRED_LOOPBACK_PORT,
    verifyTimeoutMs = VERIFY_TIMEOUT_MS,
    firstLoadTimeoutMs = FIRST_LOAD_TIMEOUT_MS,
    tabCloseGraceMs = TAB_CLOSE_GRACE_MS,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    monitorPollMs = MONITOR_POLL_MS,
    bodyTimeoutMs = LOOPBACK_BODY_TIMEOUT_MS,
    now = () => Date.now(),
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  } = options;

  if (signal?.aborted) throw new VerificationCancelledError();

  let currentStage: LosslessVerifyStage = 'PREPARING';
  const reportStage = (next: LosslessVerifyStage) => {
    if (currentStage === next) return;
    currentStage = next;
    onStage?.(next);
  };
  onStage?.('PREPARING');

  const token = randomHex(16); // 32 lowercase hex chars
  let challengeUrl = '';
  let pageLoaded = false;
  let lastHeartbeatMs = 0;
  let tabClosedAtMs = 0;
  let usingInAppWindow = false;
  const inAppRef: { handle: InAppWindowHandle | null } = { handle: null };
  const closeInAppWindow = () => {
    const handle = inAppRef.handle;
    inAppRef.handle = null;
    try {
      handle?.close();
    } catch {
      // Ignore close errors.
    }
  };

  let grantSettled = false;
  let resolveGrant!: (grant: string) => void;
  let rejectGrant!: (error: Error) => void;
  const grantPromise = new Promise<string>((resolve, reject) => {
    resolveGrant = (g: string) => {
      if (grantSettled) return;
      grantSettled = true;
      resolve(g);
    };
    rejectGrant = (err: Error) => {
      if (grantSettled) return;
      grantSettled = true;
      reject(err);
    };
  });
  // Attach a noop rejection handler immediately so aborting during bootstrap never emits an unhandled rejection.
  grantPromise.catch(() => {});

  const serverRef: { current: Server | null } = { current: null };

  const writeResponse = (
    res: ServerResponse,
    status: number,
    contentType: string,
    bodyText: string,
    extraHeaders: Record<string, string> = {},
    pendingGrant: string | null = null,
  ) => {
    const body = Buffer.from(bodyText, 'utf8');
    res.statusCode = status;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(body.byteLength));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
    if (pendingGrant) {
      const grantToDeliver = pendingGrant;
      let delivered = false;
      const deliver = () => {
        if (delivered) return;
        delivered = true;
        resolveGrant(grantToDeliver);
      };
      res.once('finish', deliver);
      res.once('close', deliver);
    }
    res.end(body);
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let pendingGrant: string | null = null;
      try {
        const addr = serverRef.current?.address() as AddressInfo | null;
        const actualPort = addr?.port ?? req.socket.localPort ?? 0;
        const expectedHost = `127.0.0.1:${actualPort}`;
        const expectedOrigin = `http://${expectedHost}`;
        const reqHost = req.headers.host?.trim().toLowerCase() ?? '';
        if (!actualPort || reqHost !== expectedHost) {
          writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
          return;
        }

        const rawUrl = req.url ?? '/';
        if (rawUrl.length > MAX_LOOPBACK_URL_CHARS) {
          writeResponse(res, 414, 'text/plain; charset=utf-8', 'URI Too Long');
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        const parsed = new URL(rawUrl, expectedOrigin);
        const pathname = parsed.pathname;
        const params = parsed.searchParams;
        const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
        const secFetchSite =
          typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].trim().toLowerCase() : undefined;
        const secFetchMode =
          typeof req.headers['sec-fetch-mode'] === 'string' ? req.headers['sec-fetch-mode'].trim().toLowerCase() : undefined;

        const callbackPath = `/session-grant/${token}`;
        const allowedMethods: Record<string, readonly string[]> = {
          [callbackPath]: ['GET'],
          '/': ['GET'],
          '/grant': ['GET', 'POST'],
          '/ping': ['GET'],
          '/status': ['GET', 'POST'],
        };

        const pathMethods = allowedMethods[pathname];
        if (!pathMethods) {
          writeResponse(res, 404, 'text/plain; charset=utf-8', 'Not found');
          return;
        }
        if (!pathMethods.includes(method)) {
          writeResponse(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed', {
            Allow: pathMethods.join(', '),
          });
          return;
        }

        // Path-specific Origin / Fetch-Metadata checks (still allow legitimate top-level navigation).
        if (pathname === callbackPath) {
          const originAllowed =
            reqOrigin === undefined ||
            reqOrigin === expectedOrigin ||
            reqOrigin === 'https://api.zarz.moe' ||
            reqOrigin === 'null';
          const blockedCrossSiteSubresource = secFetchSite === 'cross-site' && secFetchMode !== undefined && secFetchMode !== 'navigate';
          if (!originAllowed || blockedCrossSiteSubresource) {
            writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
            return;
          }
        } else if (pathname === '/') {
          if (reqOrigin !== undefined && reqOrigin !== expectedOrigin) {
            writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
            return;
          }
        } else {
          if (reqOrigin !== undefined && reqOrigin !== expectedOrigin) {
            writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
            return;
          }
          if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
            writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
            return;
          }
        }

        const drained = await drainBoundedBody(req, MAX_LOOPBACK_BODY_BYTES, bodyTimeoutMs);
        if (!drained.ok) {
          writeResponse(
            res,
            drained.status,
            'text/plain; charset=utf-8',
            drained.status === 413 ? 'Payload Too Large' : 'Request Timeout',
          );
          req.destroy();
          return;
        }

        let status = 200;
        let contentType = 'text/plain; charset=utf-8';
        let bodyText = 'ok';

        if (pathname === callbackPath) {
          contentType = 'text/html; charset=utf-8';
          const received = params.get('grant');
          if (received && received.startsWith('gr_')) {
            pendingGrant = received;
            bodyText = completePageHtml(label, true, locale);
          } else {
            status = 400;
            bodyText = completePageHtml(label, false, locale);
          }
        } else if (params.get('t') !== token) {
          status = 404;
          bodyText = 'Not found';
        } else if (pathname === '/grant') {
          const received = params.get('grant');
          if (received && received.startsWith('gr_')) {
            pendingGrant = received;
          } else {
            status = 400;
            bodyText = 'Bad Request';
          }
        } else if (pathname === '/ping') {
          pageLoaded = true;
          lastHeartbeatMs = now();
          tabClosedAtMs = 0;
          if (
            currentStage === 'BROWSER_UNREACHABLE' ||
            currentStage === 'TAB_CLOSED' ||
            currentStage === 'BROWSER_DISCONNECTED'
          ) {
            reportStage('WAITING_BROWSER');
          }
          bodyText = 'ok';
        } else if (pathname === '/status') {
          pageLoaded = true;
          lastHeartbeatMs = now();
          const event = params.get('event');
          if (event === 'popup_opened') {
            tabClosedAtMs = 0;
            reportStage('WAITING_BROWSER');
          } else if (event === 'popup_blocked') {
            tabClosedAtMs = 0;
            reportStage('POPUP_BLOCKED');
          } else if (event === 'popup_closed') {
            tabClosedAtMs = 0;
            reportStage('POPUP_CLOSED');
          } else if (event === 'tab_closed') {
            tabClosedAtMs = now();
          }
          bodyText = 'ok';
        } else if (pathname === '/') {
          contentType = 'text/html; charset=utf-8';
          pageLoaded = true;
          lastHeartbeatMs = now();
          tabClosedAtMs = 0;
          reportStage('WAITING_BROWSER');
          bodyText = verifyPageHtml(label, challengeUrl, token, locale);
        } else {
          status = 404;
          bodyText = 'Not found';
        }

        writeResponse(res, status, contentType, bodyText, {}, pendingGrant);
      } catch {
        if (!res.headersSent) {
          writeResponse(res, 400, 'text/plain; charset=utf-8', 'Bad Request');
        } else {
          res.end();
        }
        if (pendingGrant) resolveGrant(pendingGrant);
      }
    })();
  };

  const { server, port } = await createLoopbackServer(handler, preferredPort, sleep);
  serverRef.current = server;
  const origin = `http://127.0.0.1:${port}`;
  const relayUrl = `${origin}/?t=${token}`;
  const callbackUrl = `${origin}/session-grant/${token}`;

  let monitorTimer: ReturnType<typeof setInterval> | null = null;
  let overallTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => rejectGrant(new VerificationCancelledError());
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal?.aborted) throw new VerificationCancelledError();
    challengeUrl = await raceWithAbort(fetchChallenge(callbackUrl, signal), signal);
    if (signal?.aborted) throw new VerificationCancelledError();

    // Broker granted a session outright — no browser needed!
    if (!challengeUrl) {
      return { silent: true };
    }
    if (!isAllowedVerifyUrl(challengeUrl)) {
      throw new Error('Blocked verification URL');
    }

    onRelayReady?.(relayUrl);
    reportStage('WAITING_BROWSER');

    const launchInApp = () => {
      if (!openInAppWindow) return false;
      try {
        usingInAppWindow = true;
        pageLoaded = true;
        inAppRef.handle = openInAppWindow({
          label,
          challengeUrl,
          callbackUrl,
          attemptNonce: token,
          onGrant: (g) => resolveGrant(g),
          onClosed: () => rejectGrant(new VerificationWindowClosedError()),
          onError: (err) => rejectGrant(err),
        });
        onInAppWindow?.();
        return true;
      } catch {
        usingInAppWindow = false;
        return false;
      }
    };

    const openedAt = now();
    if (authMode === 'in-app' && openInAppWindow) {
      if (!launchInApp()) throw new VerificationWindowLoadError();
    } else {
      try {
        await raceWithAbort(openBrowser(relayUrl), signal);
      } catch (err) {
        if (err instanceof VerificationCancelledError || signal?.aborted) {
          throw new VerificationCancelledError();
        }
        // Fallback to isolated in-app window if available; otherwise mark browser unreachable.
        if (!launchInApp()) {
          reportStage('BROWSER_UNREACHABLE');
        }
      }
    }
    if (signal?.aborted) throw new VerificationCancelledError();

    monitorTimer = setInterval(() => {
      if (grantSettled || usingInAppWindow) return;
      const t = now();
      if (!pageLoaded && t - openedAt >= firstLoadTimeoutMs) {
        reportStage('BROWSER_UNREACHABLE');
      }
      if (tabClosedAtMs > 0 && t - tabClosedAtMs >= tabCloseGraceMs) {
        reportStage('TAB_CLOSED');
      }
      if (pageLoaded && tabClosedAtMs === 0 && lastHeartbeatMs > 0 && t - lastHeartbeatMs >= heartbeatTimeoutMs) {
        reportStage('BROWSER_DISCONNECTED');
      }
    }, monitorPollMs);
    monitorTimer.unref?.();

    overallTimer = setTimeout(() => {
      rejectGrant(new VerificationTimeoutError());
    }, verifyTimeoutMs);
    overallTimer.unref?.();

    const receivedGrant = await grantPromise;
    // Close now: a grant that arrived over the loopback server leaves the window open during the exchange.
    closeInAppWindow();
    if (signal?.aborted) throw new VerificationCancelledError();

    reportStage('EXCHANGING');
    await raceWithAbort(completeGrant(receivedGrant, signal), signal);
    return { silent: false };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (monitorTimer) clearInterval(monitorTimer);
    if (overallTimer) clearTimeout(overallTimer);
    closeInAppWindow();
    await closeServer(server);
  }
}
