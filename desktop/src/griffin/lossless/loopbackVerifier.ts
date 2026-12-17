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

export const PREFERRED_LOOPBACK_PORT = 47291;
export const MONITOR_POLL_MS = 500;
export const FIRST_LOAD_TIMEOUT_MS = 15_000;
export const TAB_CLOSE_GRACE_MS = 3_000;
export const HEARTBEAT_TIMEOUT_MS = 12_000;
export const VERIFY_TIMEOUT_MS = 180_000;

export interface InAppWindowHandle {
  close(): void;
}

export interface InAppWindowOptions {
  label: string;
  challengeUrl: string;
  callbackUrl: string;
  onGrant: (grant: string) => void;
  onClosed: () => void;
}

export interface LoopbackVerificationOptions {
  label: string;
  fetchChallenge: (callbackUrl: string) => Promise<string>;
  completeGrant: (grant: string) => Promise<void>;
  openBrowser: (url: string) => Promise<void>;
  openInAppWindow?: (opts: InAppWindowOptions) => InAppWindowHandle;
  authMode?: LosslessAuthMode;
  locale?: Locale;
  onRelayReady?: (relayUrl: string) => void;
  onStage?: (stage: LosslessVerifyStage) => void;
  signal?: AbortSignal;
  preferredPort?: number;
  verifyTimeoutMs?: number;
  firstLoadTimeoutMs?: number;
  tabCloseGraceMs?: number;
  heartbeatTimeoutMs?: number;
  monitorPollMs?: number;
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
  if(done||e.origin!=='https://api.zarz.moe'||!e.data||e.data.type!=='zarz_grant')return;
  done=true; b.hidden=true;
  try{ if(w&&!w.closed) w.close(); }catch(_){}
  fetch('/grant?t=${token}&grant='+encodeURIComponent(e.data.grant)).then(function(){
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
  const port = await listenOnPort(fallback, 0);
  return { server: fallback, port };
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
 * Runs a user-driven manual Turnstile verification via local loopback relay (primary)
 * or an isolated manual BrowserWindow (fallback / `authMode === 'in-app'`).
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
    onStage,
    signal,
    preferredPort = PREFERRED_LOOPBACK_PORT,
    verifyTimeoutMs = VERIFY_TIMEOUT_MS,
    firstLoadTimeoutMs = FIRST_LOAD_TIMEOUT_MS,
    tabCloseGraceMs = TAB_CLOSE_GRACE_MS,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    monitorPollMs = MONITOR_POLL_MS,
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

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    let pendingGrant: string | null = null;
    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = parsed.pathname;
      const params = parsed.searchParams;

      let status = 200;
      let contentType = 'text/plain; charset=utf-8';
      let bodyText = 'ok';

      if (pathname === `/session-grant/${token}`) {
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
        }
        bodyText = 'ok';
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
      } else {
        contentType = 'text/html; charset=utf-8';
        pageLoaded = true;
        lastHeartbeatMs = now();
        tabClosedAtMs = 0;
        reportStage('WAITING_BROWSER');
        bodyText = verifyPageHtml(label, challengeUrl, token, locale);
      }

      const body = Buffer.from(bodyText, 'utf8');
      res.statusCode = status;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(body.byteLength));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'close');

      // Resolve grant ONLY after response bytes have flushed to the socket (or socket closed)
      // so `server.close()` never truncates the completion HTML in the browser.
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
    } catch {
      if (!res.headersSent) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Connection', 'close');
      }
      res.end('Bad Request');
      if (pendingGrant) resolveGrant(pendingGrant);
    }
  };

  const { server, port } = await createLoopbackServer(handler, preferredPort, sleep);
  const origin = `http://127.0.0.1:${port}`;
  const relayUrl = `${origin}/?t=${token}`;
  const callbackUrl = `${origin}/session-grant/${token}`;

  let monitorTimer: ReturnType<typeof setInterval> | null = null;
  let overallTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => rejectGrant(new VerificationCancelledError());
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal?.aborted) throw new VerificationCancelledError();
    challengeUrl = await fetchChallenge(callbackUrl);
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
          onGrant: (g) => resolveGrant(g),
          onClosed: () => {
            if (!grantSettled) reportStage('TAB_CLOSED');
          },
        });
        return true;
      } catch {
        usingInAppWindow = false;
        return false;
      }
    };

    const openedAt = now();
    if (authMode === 'in-app' && openInAppWindow) {
      if (!launchInApp()) {
        reportStage('BROWSER_UNREACHABLE');
      }
    } else {
      try {
        await openBrowser(relayUrl);
      } catch {
        // Fallback to isolated in-app window if available; otherwise mark browser unreachable.
        if (!launchInApp()) {
          reportStage('BROWSER_UNREACHABLE');
        }
      }
    }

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
    if (signal?.aborted) throw new VerificationCancelledError();

    reportStage('EXCHANGING');
    await completeGrant(receivedGrant);
    return { silent: false };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (monitorTimer) clearInterval(monitorTimer);
    if (overallTimer) clearTimeout(overallTimer);
    if (inAppRef.handle) {
      try {
        inAppRef.handle.close();
      } catch {
        // Ignore close errors.
      }
      inAppRef.handle = null;
    }
    await closeServer(server);
  }
}
