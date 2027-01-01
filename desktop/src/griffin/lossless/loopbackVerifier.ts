import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { DEFAULT_LOCALE, type Locale } from '@bitchord/shared/i18n';
import { desktopT } from '../../i18n';
import { ZarzTimeoutError, randomHex } from './zarzProtocol';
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

/** The app is quitting: nothing may outlive the attempt, not even to tell the guide tab. */
export class VerificationShutdownError extends VerificationCancelledError {}

/** How an attempt ended. The only thing a guide tab is ever told, besides `pending`/`completing`. */
export type LoopbackOutcome = 'succeeded' | 'cancelled' | 'timed_out' | 'failed';

export const PREFERRED_LOOPBACK_PORT = 47291;
export const MONITOR_POLL_MS = 500;
export const FIRST_LOAD_TIMEOUT_MS = 15_000;
export const TAB_CLOSE_GRACE_MS = 3_000;
export const HEARTBEAT_TIMEOUT_MS = 12_000;
export const VERIFY_TIMEOUT_MS = 180_000;
export const MAX_LOOPBACK_URL_CHARS = 4_096;
export const MAX_LOOPBACK_BODY_BYTES = 4_096;
export const LOOPBACK_BODY_TIMEOUT_MS = 3_000;
/** How long an ended attempt keeps answering guide tabs that have not heard the outcome yet. */
export const OUTCOME_GRACE_MS = 2_000;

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
  onStage?: (stage: LosslessVerifyStage) => void;
  signal?: AbortSignal;
  preferredPort?: number;
  verifyTimeoutMs?: number;
  firstLoadTimeoutMs?: number;
  tabCloseGraceMs?: number;
  heartbeatTimeoutMs?: number;
  monitorPollMs?: number;
  bodyTimeoutMs?: number;
  outcomeGraceMs?: number;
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

function completePageHtml(label: string, text: string, autoClose: boolean, locale: Locale): string {
  const appName = GRIFFIN_BRAND.appName;
  const title = desktopT(locale, 'lossless.pageTitle', { label });
  const closeScript = autoClose ? '<script>setTimeout(function(){try{window.close();}catch(_){}},400);</script>' : '';
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><title>${escapeHtml(title)} · ${escapeHtml(appName)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#f4f4f5;font:15px/1.55 'Pretendard','Malgun Gothic',system-ui,sans-serif}
main{text-align:center;max-width:440px;padding:32px;background:#18181b;border:1px solid rgba(255,255,255,.1);border-radius:16px}
h1{margin:0 0 12px;font-size:20px}p{margin:0;color:#a1a1aa}</style></head><body><main><h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>${closeScript}</main></body></html>`;
}

function outcomeText(outcome: LoopbackOutcome, label: string, locale: Locale): string {
  const appName = GRIFFIN_BRAND.appName;
  switch (outcome) {
    case 'succeeded':
      return desktopT(locale, 'lossless.pageDone', { label, appName });
    case 'cancelled':
      return desktopT(locale, 'lossless.pageCancelled', { appName });
    case 'timed_out':
      return desktopT(locale, 'lossless.pageTimedOut', { appName });
    case 'failed':
      return desktopT(locale, 'lossless.pageFailed', { appName });
  }
}

/**
 * The guide tab. It opens the check as soon as it loads, since the user already asked for it in the app.
 * A browser that blocks the unclicked popup gets a notice and a button instead. The tab then polls `/ping`
 * for the attempt's state, since in redirect mode only the popup talks to the app.
 */
function verifyPageHtml(label: string, challengeUrl: string, token: string, pageId: string, locale: Locale): string {
  const appName = GRIFFIN_BRAND.appName;
  const title = desktopT(locale, 'lossless.pageTitle', { label });
  // Escaped, so that no value can end the script it stands in.
  const js = (value: string) => JSON.stringify(value).replace(/</g, '\\u003c');
  const openBtn = js(desktopT(locale, 'lossless.pageOpenBtn'));
  const end = (outcome: LoopbackOutcome, warn: boolean, closeAfterMs: number) =>
    `${outcome}:[${js(outcomeText(outcome, label, locale))},${warn},${closeAfterMs}]`;

  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><title>${escapeHtml(title)} · ${escapeHtml(appName)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#f4f4f5;font:15px/1.55 'Pretendard','Malgun Gothic',system-ui,sans-serif}
main{text-align:center;max-width:440px;padding:32px;background:#18181b;border:1px solid rgba(255,255,255,.1);border-radius:16px;box-shadow:0 16px 40px rgba(0,0,0,.45)}
h1{margin:0 0 12px;font-size:20px;font-weight:700}p{margin:0 0 22px;color:#a1a1aa}p.warn{color:#fca5a5}
button{font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:999px;background:#fff;color:#09090b;cursor:pointer}
button:hover{background:#e4e4e7}</style></head><body><main><h1>${escapeHtml(title)}</h1>
<p id="s"></p>
<button id="b" hidden></button></main><script>
var s=document.getElementById('s'),b=document.getElementById('b'),q='?t=${token}&p=${pageId}';
var w=null,popupClosed=false,grant='',done=false,busy=false,misses=0;
var ends={${end('succeeded', false, 400)},${end('cancelled', false, 1500)},${end('timed_out', true, 1500)},${end('failed', true, 1500)}};
function show(txt,warn,btn){ s.textContent=txt; s.className=warn?'warn':''; b.hidden=!btn; if(btn) b.textContent=btn; }
function report(ev){ try{ fetch('/status'+q+'&event='+ev,{keepalive:true}).catch(function(){}); }catch(_){} }
function closePopup(){ try{ if(w&&!w.closed) w.close(); }catch(_){} w=null; }
function openCheck(){
  popupClosed=false;
  try{ w=window.open(${js(challengeUrl)},'zarz','width=520,height=760'); }catch(_){ w=null; }
  if(!w||w.closed){ w=null; show(${js(desktopT(locale, 'lossless.pageBlocked'))},true,${openBtn}); report('popup_blocked'); }
  else { show(${js(desktopT(locale, 'lossless.pageOpened'))},false,''); report('popup_opened'); }
}
function stop(txt,warn){ done=true; clearInterval(timer); closePopup(); show(txt,warn,''); }
function sendGrant(){
  show(${js(desktopT(locale, 'lossless.pageSaving', { appName }))},false,'');
  fetch('/grant'+q+'&grant='+encodeURIComponent(grant),{method:'POST'}).then(function(r){ if(!r.ok) throw new Error(); }).catch(function(){
    if(done) return;
    show(${js(desktopT(locale, 'lossless.pageSendFailed', { appName }))},true,${js(desktopT(locale, 'lossless.pageResendBtn'))});
    b.onclick=sendGrant;
  });
}
function poll(){
  if(done||busy) return;
  busy=true;
  var wasClosed=popupClosed;
  fetch('/ping'+q).then(function(r){ if(!r.ok) throw new Error(); return r.json(); }).then(function(d){
    busy=false; misses=0;
    if(done) return;
    var end=ends[d.state];
    if(end){ stop(end[0],end[1]); setTimeout(function(){ try{ window.close(); }catch(_){} },end[2]); }
    else if(d.state==='completing'){ popupClosed=false; show(${js(desktopT(locale, 'lossless.pageSaving', { appName }))},false,''); }
    else if(wasClosed&&popupClosed&&!grant){ popupClosed=false; show(${js(desktopT(locale, 'lossless.pagePopupClosed'))},true,${openBtn}); report('popup_closed'); }
  }).catch(function(){
    busy=false;
    if(!done&&++misses>=4) stop(${js(desktopT(locale, 'lossless.pageLost', { appName }))},true);
  });
}
b.onclick=openCheck;
var timer=setInterval(function(){
  if(w&&w.closed){ w=null; popupClosed=true; }
  poll();
},500);
window.addEventListener('pagehide',function(){
  if(!done&&navigator.sendBeacon){ navigator.sendBeacon('/status'+q+'&event=tab_closed'); }
});
window.addEventListener('message',function(e){
  if(done||grant||!w||e.source!==w||e.origin!=='https://api.zarz.moe'||!e.data||e.data.type!=='zarz_grant'||typeof e.data.grant!=='string'||e.data.grant.indexOf('gr_')!==0)return;
  grant=e.data.grant;
  closePopup();
  sendGrant();
});
openCheck();
</script></body></html>`;
}

/**
 * Ports Chromium and fetch refuse to open, whatever listens there ("bad ports", https://fetch.spec.whatwg.org/#port-blocking).
 * Windows can hand one out: where its range of free ports starts at 1024, about 25 of them are in it.
 */
const BROWSER_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554,
  556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

export const isBrowserBlockedPort = (port: number): boolean => BROWSER_BLOCKED_PORTS.has(port);

/** How many more times a free port is asked for when the system hands out one no browser opens. */
const MAX_REBINDS = 10;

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

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

/** An ended attempt whose guide tabs have not all heard the outcome yet. */
interface FinishedAttempt {
  outcome: LoopbackOutcome;
  port: number;
  /** The server answering for it: its own, or that of a later attempt which took over the port. */
  server: Server;
  /** Guide tabs still to be told. */
  pages: Set<string>;
  settle: () => Promise<void>;
}

/** Ended attempts by their one-time token. */
const finishedAttempts = new Map<string, FinishedAttempt>();
/** Servers owned by an attempt that is still running. */
const activeServers = new Set<Server>();

/** Closes [server] unless a running attempt or an unheard outcome still needs it. */
async function closeIfUnused(server: Server): Promise<void> {
  if (activeServers.has(server)) return;
  for (const attempt of finishedAttempts.values()) {
    if (attempt.server === server) return;
  }
  await closeServer(server);
}

function keepOutcome(
  token: string,
  attempt: Omit<FinishedAttempt, 'settle'>,
  graceMs: number,
): void {
  const settle = async () => {
    clearTimeout(timer);
    if (finishedAttempts.delete(token)) await closeIfUnused(finished.server);
  };
  const timer = setTimeout(() => void settle(), graceMs);
  timer.unref?.();
  const finished: FinishedAttempt = { ...attempt, settle };
  finishedAttempts.set(token, finished);
}

/** Forgets every ended attempt and closes its server now (app shutdown). */
export function closeFinishedAttempts(): void {
  for (const attempt of [...finishedAttempts.values()]) void attempt.settle();
}

/**
 * Closes the server of an ended attempt that still holds [port], so the next attempt binds it without
 * waiting. The outcome stays in [finishedAttempts] for the new server to deliver.
 */
async function takeOverPort(port: number): Promise<void> {
  // An attempt aborted in this same tick has to unwind before its server counts as finished.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const held = new Set<Server>();
  for (const attempt of finishedAttempts.values()) {
    if (attempt.port === port && !activeServers.has(attempt.server)) held.add(attempt.server);
  }
  await Promise.all([...held].map(closeServer));
}

/**
 * Creates a `127.0.0.1` HTTP server bound to [preferredPort] (2 attempts, 100ms apart),
 * falling back to an ephemeral port (`0`) when busy. Never a port the browser would refuse to open.
 */
export async function createLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  preferredPort: number = PREFERRED_LOOPBACK_PORT,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  listen: (server: Server, port: number) => Promise<number> = listenOnPort,
): Promise<{ server: Server; port: number }> {
  if (preferredPort > 0 && !isBrowserBlockedPort(preferredPort)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await takeOverPort(preferredPort);
      const server = http.createServer(handler);
      configureServerTimeouts(server);
      try {
        const port = await listen(server, preferredPort);
        return { server, port };
      } catch (err) {
        server.close();
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EADDRINUSE' && code !== 'EACCES') throw err;
        if (attempt === 0) await sleep(100);
      }
    }
  }
  // Held until the end, so the system can't hand the same one out again.
  const blocked: Server[] = [];
  try {
    for (let rebinds = 0; rebinds <= MAX_REBINDS; rebinds++) {
      const server = http.createServer(handler);
      configureServerTimeouts(server);
      const port = await listen(server, 0);
      if (!isBrowserBlockedPort(port)) return { server, port };
      blocked.push(server);
    }
    throw new Error('No loopback port that a browser can open');
  } finally {
    await Promise.all(blocked.map(closeServer));
  }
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
    bodyTimeoutMs = LOOPBACK_BODY_TIMEOUT_MS,
    outcomeGraceMs = OUTCOME_GRACE_MS,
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
  let grantReceived = false;
  const outcomeRef: { current: LoopbackOutcome | null } = { current: null };
  /** Guide tabs that are open right now, by the id each was served with. */
  const openPages = new Set<string>();
  let lastPageId = 0;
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

        const pageId = /^\d{1,6}$/.exec(params.get('p') ?? '')?.[0] ?? null;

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
          const ended = outcomeRef.current;
          if (ended) {
            status = ended === 'succeeded' ? 200 : 410;
            bodyText = completePageHtml(label, outcomeText(ended, label, locale), true, locale);
          } else if (received && received.startsWith('gr_')) {
            pendingGrant = received;
            bodyText = completePageHtml(label, outcomeText('succeeded', label, locale), true, locale);
          } else {
            status = 400;
            bodyText = completePageHtml(label, outcomeText('failed', label, locale), false, locale);
          }
        } else if (outcomeRef.current || params.get('t') !== token) {
          // Only the outcome of an ended attempt (this one, or one whose port was taken over) is left to tell.
          const finished = finishedAttempts.get(params.get('t') ?? '');
          if (finished && pathname === '/ping') {
            contentType = 'application/json; charset=utf-8';
            bodyText = JSON.stringify({ state: finished.outcome });
            res.once('finish', () => {
              if (pageId) finished.pages.delete(pageId);
              if (finished.pages.size === 0) void finished.settle();
            });
          } else {
            status = 404;
            bodyText = 'Not found';
          }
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
          if (pageId) openPages.add(pageId);
          contentType = 'application/json; charset=utf-8';
          bodyText = JSON.stringify({ state: grantReceived ? 'completing' : 'pending' });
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
            if (pageId) openPages.delete(pageId);
          }
          bodyText = 'ok';
        } else if (pathname === '/') {
          contentType = 'text/html; charset=utf-8';
          pageLoaded = true;
          lastHeartbeatMs = now();
          tabClosedAtMs = 0;
          reportStage('WAITING_BROWSER');
          const servedId = String(++lastPageId);
          openPages.add(servedId);
          bodyText = verifyPageHtml(label, challengeUrl, token, servedId, locale);
        } else {
          status = 404;
          bodyText = 'Not found';
        }

        if (pendingGrant) grantReceived = true;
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
  activeServers.add(server);
  for (const finished of finishedAttempts.values()) {
    if (finished.port === port) finished.server = server;
  }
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
          onClosed: () => {
            if (!grantSettled) reportStage('TAB_CLOSED');
          },
          onError: (err) => rejectGrant(err),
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
    if (signal?.aborted) throw new VerificationCancelledError();

    reportStage('EXCHANGING');
    await raceWithAbort(completeGrant(receivedGrant, signal), signal);
    outcomeRef.current = 'succeeded';
    return { silent: false };
  } catch (error) {
    if (signal?.aborted || error instanceof VerificationCancelledError) outcomeRef.current = 'cancelled';
    else if (error instanceof VerificationTimeoutError || error instanceof ZarzTimeoutError) outcomeRef.current = 'timed_out';
    else outcomeRef.current = 'failed';
    throw error;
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
    // Leave the server up for a moment when a guide tab still has to hear how this ended. The caller never waits for it.
    activeServers.delete(server);
    if (outcomeRef.current && openPages.size > 0 && !(signal?.reason instanceof VerificationShutdownError)) {
      keepOutcome(token, { outcome: outcomeRef.current, port, server, pages: openPages }, outcomeGraceMs);
    }
    await closeIfUnused(server);
  }
}
