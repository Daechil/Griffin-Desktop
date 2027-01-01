import http from 'node:http';
import vm from 'node:vm';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PREFERRED_LOOPBACK_PORT,
  VerificationCancelledError,
  VerificationShutdownError,
  VerificationTimeoutError,
  closeFinishedAttempts,
  createLoopbackServer,
  isAllowedVerifyUrl,
  isBrowserBlockedPort,
  runLoopbackVerification,
  type InAppWindowOptions,
  type LoopbackVerificationOptions,
  type LosslessVerifyStage,
} from './loopbackVerifier';
import { LosslessManager, type LosslessNotice } from './losslessManager';
import { QobuzProvider, TidalProvider } from './losslessProviders';
import { LosslessConfigStore, type SafeStorageLike } from './losslessStore';
import { ZarzSession } from './zarzSession';

async function getStatus(url: string): Promise<{ status: number; body: string }> {
  const res = await fetch(url);
  return { status: res.status, body: await res.text() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitUntilAsync(predicate: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate()) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('loopbackVerifier', () => {
  it('skips browser when broker returns silent grant ("")', async () => {
    let browserOpened = false;
    let grantCalled = false;
    const stages: LosslessVerifyStage[] = [];

    const result = await runLoopbackVerification({
      label: 'Tidal',
      preferredPort: 0,
      fetchChallenge: async () => '',
      completeGrant: async () => {
        grantCalled = true;
      },
      openBrowser: async () => {
        browserOpened = true;
      },
      onStage: (s) => stages.push(s),
    });

    expect(result).toEqual({ silent: true });
    expect(browserOpened).toBe(false);
    expect(grantCalled).toBe(false);
    expect(stages).toEqual(['PREPARING']);
  });

  it('completes on direct /session-grant/{token} callback after flushing complete HTML', async () => {
    const callbackReady = deferred<string>();
    const stages: LosslessVerifyStage[] = [];
    let completedGrant = '';

    const run = runLoopbackVerification({
      label: 'Tidal',
      preferredPort: 0,
      fetchChallenge: async (cb) => {
        callbackReady.resolve(cb);
        return 'https://api.zarz.moe/v2/challenge?id=demo';
      },
      completeGrant: async (g) => {
        completedGrant = g;
      },
      openBrowser: async () => {},
      onStage: (s) => stages.push(s),
    });

    const cbUrl = await callbackReady.promise;
    const reply = await getStatus(`${cbUrl}?grant=gr_direct_123`);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('Tidal 인증을 마쳤어요');

    const outcome = await run;
    expect(outcome).toEqual({ silent: false });
    expect(completedGrant).toBe('gr_direct_123');
    expect(stages).toContain('WAITING_BROWSER');
    expect(stages).toContain('EXCHANGING');
  });

  it('completes on /grant relay endpoint and rejects invalid token with 404', async () => {
    const relayReady = deferred<string>();
    let completedGrant = '';

    const run = runLoopbackVerification({
      label: 'Qobuz',
      preferredPort: 0,
      fetchChallenge: async () => 'https://api.zarz.moe/v2/challenge?id=qobuz',
      completeGrant: async (g) => {
        completedGrant = g;
      },
      openBrowser: async () => {},
      onRelayReady: (url) => relayReady.resolve(url),
    });

    const relayUrl = await relayReady.promise;
    const origin = relayUrl.split('/?')[0]!;
    const token = new URL(relayUrl).searchParams.get('t')!;

    expect((await getStatus(`${origin}/grant?t=wrongtoken&grant=gr_bad`)).status).toBe(404);
    expect((await getStatus(`${origin}/?t=${token}`)).status).toBe(200);
    expect((await getStatus(`${origin}/grant?t=${token}&grant=gr_relay_456`)).status).toBe(200);

    await run;
    expect(completedGrant).toBe('gr_relay_456');
  });

  it('tracks popup_blocked, popup_closed, tab_closed, heartbeat disconnect, and /ping recovery', async () => {
    const relayReady = deferred<string>();
    const stages: LosslessVerifyStage[] = [];

    const run = runLoopbackVerification({
      label: 'Tidal',
      preferredPort: 0,
      fetchChallenge: async () => 'https://api.zarz.moe/v2/challenge?id=events',
      completeGrant: async () => {},
      openBrowser: async () => {},
      onRelayReady: (url) => relayReady.resolve(url),
      onStage: (s) => stages.push(s),
      monitorPollMs: 30,
      tabCloseGraceMs: 60,
      heartbeatTimeoutMs: 120,
    });

    const relayUrl = await relayReady.promise;
    const origin = relayUrl.split('/?')[0]!;
    const token = new URL(relayUrl).searchParams.get('t')!;

    expect((await getStatus(`${origin}/?t=${token}`)).status).toBe(200);
    expect((await getStatus(`${origin}/status?t=${token}&event=popup_blocked`)).status).toBe(200);
    expect((await getStatus(`${origin}/status?t=${token}&event=popup_closed`)).status).toBe(200);
    expect((await getStatus(`${origin}/status?t=${token}&event=tab_closed`)).status).toBe(200);

    await waitUntil(() => stages.includes('TAB_CLOSED'));
    expect(stages).toContain('POPUP_BLOCKED');
    expect(stages).toContain('POPUP_CLOSED');
    expect(stages).toContain('TAB_CLOSED');

    // Recover via /ping, then wait for heartbeat timeout -> BROWSER_DISCONNECTED
    expect((await getStatus(`${origin}/ping?t=${token}`)).status).toBe(200);
    await waitUntil(() => stages.includes('BROWSER_DISCONNECTED'));
    expect(stages).toContain('BROWSER_DISCONNECTED');

    expect((await getStatus(`${origin}/grant?t=${token}&grant=gr_done`)).status).toBe(200);
    await run;
  });

  it('binds preferred port when free and falls back to ephemeral port when busy', async () => {
    const noop = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end('ok');
    const first = await createLoopbackServer(noop, 0, async () => {});
    let second: { server: http.Server; port: number } | null = null;
    try {
      const busyPort = first.port;
      second = await createLoopbackServer(noop, busyPort, async () => {});
      expect(second.port).toBeGreaterThan(0);
      expect(second.port).not.toBe(busyPort);
    } finally {
      await new Promise<void>((r) => second?.server.close(() => r()) ?? r());
      await new Promise<void>((r) => first.server.close(() => r()));
    }
  });

  describe('ports no browser opens', () => {
    const noop = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end('ok');
    /** Binds for real, but says the system handed out [ports] first. */
    function handingOut(...ports: number[]) {
      const servers: http.Server[] = [];
      const asked: number[] = [];
      const listen = async (server: http.Server, port: number) => {
        servers.push(server);
        asked.push(port);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        return ports[servers.length - 1] ?? 50_000;
      };
      return { servers, asked, listen };
    }
    const noSleep = async () => {};

    it('knows them', () => {
      for (const port of [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6669, 6679, 6697, 10080]) {
        expect(isBrowserBlockedPort(port), `${port}`).toBe(true);
      }
      for (const port of [1024, 6664, 6670, 8080, PREFERRED_LOOPBACK_PORT, 50_000]) expect(isBrowserBlockedPort(port), `${port}`).toBe(false);
    });

    it('agrees with fetch, which refuses them before it connects', async () => {
      for (const port of [6000, 6667, 10080]) {
        const refused = await fetch(`http://127.0.0.1:${port}/`).catch((e: Error) => (e.cause as Error).message);
        expect(refused).toBe('bad port');
      }
    });

    it('binds again until it has another, then lets go of the blocked ones', async () => {
      const system = handingOut(6000, 10080, 50_123);
      const { server, port } = await createLoopbackServer(noop, 0, noSleep, system.listen);
      try {
        expect(port).toBe(50_123);
        expect(server).toBe(system.servers[2]);
        expect(system.servers.map((s) => s.listening)).toEqual([false, false, true]);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('never asks for a blocked port by name', async () => {
      const system = handingOut(50_123);
      const { server } = await createLoopbackServer(noop, 6667, noSleep, system.listen);
      await new Promise<void>((r) => server.close(() => r()));
      expect(system.asked).toEqual([0]);
    });

    it('gives up after binding 10 more times, with nothing left open', async () => {
      const system = handingOut(...Array.from({ length: 30 }, () => 6000));
      await expect(createLoopbackServer(noop, 0, noSleep, system.listen)).rejects.toThrow(/port/i);
      expect(system.servers).toHaveLength(11);
      expect(system.servers.some((s) => s.listening)).toBe(false);
    });

    it('closes the blocked ones when a later bind fails', async () => {
      const system = handingOut(6000);
      const listen = (server: http.Server, port: number) =>
        system.servers.length ? Promise.reject(new Error('no ports left')) : system.listen(server, port);
      await expect(createLoopbackServer(noop, 0, noSleep, listen)).rejects.toThrow('no ports left');
      expect(system.servers[0]!.listening).toBe(false);
    });
  });

  it('strictly restricts verification URLs to HTTPS api.zarz.moe and Cloudflare Turnstile hosts', async () => {
    expect(isAllowedVerifyUrl('https://api.zarz.moe/v2/challenge?id=abc')).toBe(true);
    expect(isAllowedVerifyUrl('https://challenges.cloudflare.com/turnstile/v0/api.js')).toBe(true);
    expect(isAllowedVerifyUrl('https://sub.challenges.cloudflare.com/check')).toBe(true);
    expect(isAllowedVerifyUrl('http://api.zarz.moe/v2/challenge?id=abc')).toBe(false);
    expect(isAllowedVerifyUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedVerifyUrl('file:///C:/Windows/win.ini')).toBe(false);
    expect(isAllowedVerifyUrl('https://api.zarz.moe.evil.com/challenge')).toBe(false);
    expect(isAllowedVerifyUrl('https://api.zarz.moe@evil.com/challenge')).toBe(false);
    expect(isAllowedVerifyUrl('https://api.zarz.moe:8443/v2/challenge')).toBe(false);

    const openBrowser = vi.fn(async () => {});
    const openInAppWindow = vi.fn(() => ({ close() {} }));
    await expect(
      runLoopbackVerification({
        label: 'Tidal',
        preferredPort: 0,
        fetchChallenge: async () => 'javascript:alert(1)',
        completeGrant: async () => {},
        openBrowser,
        openInAppWindow,
      }),
    ).rejects.toThrow('Blocked verification URL');
    expect(openBrowser).not.toHaveBeenCalled();
    expect(openInAppWindow).not.toHaveBeenCalled();
  });

  it('cancelling during bootstrap propagates abort signal and emits zero unhandled rejections (P1-6)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      const bootstrapStarted = deferred<void>();
      let observedSignal: AbortSignal | undefined;

      const run = runLoopbackVerification({
        label: 'Tidal',
        preferredPort: 0,
        signal: controller.signal,
        fetchChallenge: async (_cb, sig) => {
          observedSignal = sig;
          bootstrapStarted.resolve();
          return new Promise<string>(() => {
            // Never resolves unless cancelled
          });
        },
        completeGrant: async () => {},
        openBrowser: async () => {},
      });

      await bootstrapStarted.promise;
      controller.abort();

      await expect(run).rejects.toBeInstanceOf(VerificationCancelledError);
      expect(observedSignal?.aborted).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('transitions cleanly to error and closes resources when isolated in-app window load fails (P1-6)', async () => {
    let closedCount = 0;
    const run = runLoopbackVerification({
      label: 'Tidal',
      preferredPort: 0,
      authMode: 'in-app',
      fetchChallenge: async () => 'https://api.zarz.moe/v2/challenge?id=fail-load',
      completeGrant: async () => {},
      openBrowser: async () => {},
      openInAppWindow: (opts) => {
        expect(opts.attemptNonce).toMatch(/^[a-f0-9]{32}$/);
        queueMicrotask(() => opts.onError?.(new Error('VERIFY_WINDOW_LOAD_FAILED')));
        return {
          close: () => {
            closedCount++;
          },
        };
      },
    });

    await expect(run).rejects.toThrow('VERIFY_WINDOW_LOAD_FAILED');
    expect(closedCount).toBe(1);
  });

  it('falls back to the app window when the external browser fails to launch', async () => {
    const openInAppWindow = vi.fn((opts: InAppWindowOptions) => {
      queueMicrotask(() => opts.onGrant('gr_fallback'));
      return { close() {} };
    });
    const completeGrant = vi.fn(async () => {});
    const result = await runLoopbackVerification({
      label: 'Tidal',
      preferredPort: 0,
      authMode: 'external',
      fetchChallenge: async () => 'https://api.zarz.moe/v2/challenge?id=fallback',
      completeGrant,
      openBrowser: async () => {
        throw new Error('no browser');
      },
      openInAppWindow,
    });
    expect(result).toEqual({ silent: false });
    expect(openInAppWindow).toHaveBeenCalledTimes(1);
    expect(completeGrant).toHaveBeenCalledWith('gr_fallback', undefined);
  });

  it('hardens loopback callback against bad Host, unknown path, wrong method, cross-origin, oversized body, and binds postMessage sender (P2-2)', async () => {
    const relayReady = deferred<string>();
    const callbackReady = deferred<string>();
    let completedGrant = '';

    const run = runLoopbackVerification({
      label: 'Tidal',
      preferredPort: 0,
      fetchChallenge: async (cb) => {
        callbackReady.resolve(cb);
        return 'https://api.zarz.moe/v2/challenge?id=harden';
      },
      completeGrant: async (g) => {
        completedGrant = g;
      },
      openBrowser: async () => {},
      onRelayReady: (url) => relayReady.resolve(url),
    });

    const relayUrl = await relayReady.promise;
    const cbUrl = await callbackReady.promise;
    const parsedRelay = new URL(relayUrl);
    const origin = parsedRelay.origin;
    const port = Number(parsedRelay.port);
    const token = parsedRelay.searchParams.get('t')!;

    // 1. Unknown path even with valid token must return 404 (no catch-all serving relay HTML)
    expect((await getStatus(`${origin}/unexpected?t=${token}`)).status).toBe(404);

    // 2. Disallowed HTTP method on /ping or /session-grant must return 405
    const badMethod = await fetch(`${origin}/ping?t=${token}`, { method: 'DELETE' });
    expect(badMethod.status).toBe(405);

    // 3. Cross-origin Origin header on /grant must return 403
    const crossOriginGrant = await fetch(`${origin}/grant?t=${token}&grant=gr_evil`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    expect(crossOriginGrant.status).toBe(403);

    // 4. Oversized body (>4096 bytes) on POST /status must return 413
    const bigBody = await fetch(`${origin}/status?t=${token}&event=popup_opened`, {
      method: 'POST',
      body: 'x'.repeat(5_000),
    });
    expect(bigBody.status).toBe(413);

    // 5. Mismatched Host header (DNS rebinding) must return 403
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/?t=${token}`,
          method: 'GET',
          headers: { Host: 'evil.rebind.example:47291' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(badHostStatus).toBe(403);

    // 6. Verify relay HTML binds e.source !== w and gr_ prefix in postMessage listener
    const relayHtml = await getStatus(`${origin}/?t=${token}`);
    expect(relayHtml.status).toBe(200);
    expect(relayHtml.body).toContain('e.source!==w');
    expect(relayHtml.body).toContain("e.data.grant.indexOf('gr_')!==0");

    // 7. Cross-site non-navigation subresource request to /session-grant/{token} is rejected with 403
    const crossSiteSubresource = await new Promise<number>((resolve, reject) => {
      const parsedCb = new URL(`${cbUrl}?grant=gr_blocked_cors`);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `${parsedCb.pathname}${parsedCb.search}`,
          method: 'GET',
          headers: {
            Host: `127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'cross-site',
            'Sec-Fetch-Mode': 'cors',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(crossSiteSubresource).toBe(403);

    // 8. Legitimate top-level navigation to /session-grant/{token} still succeeds
    const validCallbackStatus = await new Promise<number>((resolve, reject) => {
      const parsedCb = new URL(`${cbUrl}?grant=gr_valid_nav`);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `${parsedCb.pathname}${parsedCb.search}`,
          method: 'GET',
          headers: {
            Host: `127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'cross-site',
            'Sec-Fetch-Mode': 'navigate',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(validCallbackStatus).toBe(200);

    await run;
    expect(completedGrant).toBe('gr_valid_nav');
  });
});

async function freePort(): Promise<number> {
  const { server, port } = await createLoopbackServer((_req, res) => res.end(), 0);
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** True while something still accepts connections on [origin]. */
async function isListening(origin: string): Promise<boolean> {
  return fetch(origin).then(
    () => true,
    () => false,
  );
}

/** Starts an external-browser attempt and resolves once its guide tab address is known. */
async function startAttempt(overrides: Partial<LoopbackVerificationOptions> = {}) {
  const relay = deferred<string>();
  let callbackUrl = '';
  const grants: string[] = [];
  const run = runLoopbackVerification({
    label: 'Tidal',
    preferredPort: 0,
    fetchChallenge: async (cb) => {
      callbackUrl = cb;
      return 'https://api.zarz.moe/v2/challenge?id=guide';
    },
    completeGrant: async (g) => {
      grants.push(g);
    },
    openBrowser: async () => {},
    onRelayReady: (url) => relay.resolve(url),
    ...overrides,
  });
  run.catch(() => {});
  const relayUrl = await relay.promise;
  const { origin, port, searchParams } = new URL(relayUrl);
  const token = searchParams.get('t')!;
  const pingUrl = `${origin}/ping?t=${token}&p=1`;
  return { run, relayUrl, origin, port: Number(port), token, callbackUrl, pingUrl, grants };
}

/** Loads the real guide tab page and runs its script against a hand-driven fake browser. */
async function openGuideTab(relayUrl: string, opts: { blockPopups?: boolean | 'closed' | 'throws' } = {}) {
  const html = await (await fetch(relayUrl)).text();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
  const status = { textContent: '', className: '' };
  const [, buttonAttrs, buttonText] = /<button id="b"([^>]*)>([^<]*)</.exec(html)!;
  const button = { textContent: buttonText!, hidden: buttonAttrs!.includes('hidden'), onclick: null as null | (() => void) };
  const popups: Array<{ closed: boolean; close(): void }> = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const texts: Array<{ text: string; warn: boolean }> = [];
  const page = { status, button, popups, texts, openCalls: 0, opened: [] as string[], closeCalls: 0, failPosts: 0 };
  let tick: (() => void) | null = null;
  const windowStub = {
    open: (url: string) => {
      page.openCalls++;
      page.opened.push(url);
      if (opts.blockPopups === 'throws') throw new Error('blocked');
      if (opts.blockPopups === true) return null;
      const popup = {
        closed: opts.blockPopups === 'closed',
        close() {
          popup.closed = true;
        },
      };
      popups.push(popup);
      return popup;
    },
    close: () => {
      page.closeCalls++;
    },
    addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
  };
  vm.runInNewContext(script, {
    window: windowStub,
    navigator: {},
    document: { getElementById: (id: string) => (id === 's' ? status : button) },
    fetch: async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && page.failPosts > 0) {
        page.failPosts--;
        throw new TypeError('Failed to fetch');
      }
      return fetch(new URL(path, relayUrl), init);
    },
    setInterval: (fn: () => void) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      tick = null;
    },
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
  });
  return Object.assign(page, {
    click: () => button.onclick?.(),
    /** The user allows popups for the page, as from the browser's address bar. */
    allowPopups: () => {
      opts.blockPopups = false;
    },
    /** Lets the page's 500 ms timer fire until [until] holds, recording every message it shows. */
    async runUntil(until: () => boolean) {
      const deadline = Date.now() + 3_000;
      while (!until() && Date.now() < deadline) {
        tick?.();
        await new Promise((r) => setTimeout(r, 15));
        texts.push({ text: status.textContent, warn: status.className === 'warn' });
      }
      expect(until()).toBe(true);
    },
    postGrant: (grant: string) =>
      listeners.get('message')!({
        source: popups.at(-1),
        origin: 'https://api.zarz.moe',
        data: { type: 'zarz_grant', grant },
      }),
  });
}

describe('guide tab outcome reporting', () => {
  it('tells the guide tab about a redirect-mode success while the next attempt takes the same port at once', async () => {
    const preferredPort = await freePort();
    const exchange = deferred<void>();
    const first = await startAttempt({ preferredPort, completeGrant: () => exchange.promise, outcomeGraceMs: 2_000 });
    expect(first.port).toBe(preferredPort);
    await getStatus(first.relayUrl);
    expect(await getStatus(first.pingUrl)).toEqual({ status: 200, body: '{"state":"pending"}' });

    await getStatus(`${first.callbackUrl}?grant=gr_redirect`);
    expect((await getStatus(first.pingUrl)).body).toBe('{"state":"completing"}');
    exchange.resolve();
    await first.run;

    const sleep = vi.fn(async () => {});
    const second = await startAttempt({ label: 'Qobuz', preferredPort, sleep, outcomeGraceMs: 100 });
    expect(second.port).toBe(preferredPort);
    expect(sleep).not.toHaveBeenCalled();

    // The first tab still gets its own result, exactly once, and nothing but the state word.
    expect(await getStatus(first.pingUrl)).toEqual({ status: 200, body: '{"state":"succeeded"}' });
    expect((await getStatus(first.pingUrl)).status).toBe(404);
    expect((await getStatus(second.pingUrl)).body).toBe('{"state":"pending"}');

    await getStatus(`${second.callbackUrl}?grant=gr_second`);
    await second.run;
    expect(second.grants).toEqual(['gr_second']);
    await waitUntilAsync(async () => !(await isListening(second.origin)));
    expect(await isListening(second.origin)).toBe(false);
  });

  it('reports cancel, timeout, and failure, then stops listening as soon as the tab has heard', async () => {
    const abort = new AbortController();
    const cases = [
      {
        state: 'cancelled',
        error: VerificationCancelledError,
        options: { signal: abort.signal },
        end: async () => abort.abort(),
      },
      { state: 'timed_out', error: VerificationTimeoutError, options: { verifyTimeoutMs: 80 }, end: async () => {} },
      {
        state: 'failed',
        error: Error,
        options: {
          completeGrant: async () => {
            throw new Error('SECRET_UPSTREAM_DETAIL');
          },
        },
        end: async (cb: string) => void (await getStatus(`${cb}?grant=gr_fail`)),
      },
    ];
    for (const c of cases) {
      const attempt = await startAttempt({ ...c.options, outcomeGraceMs: 60_000 });
      await getStatus(attempt.relayUrl);
      await c.end(attempt.callbackUrl);
      await expect(attempt.run).rejects.toBeInstanceOf(c.error);

      const reply = await getStatus(attempt.pingUrl);
      expect(reply).toEqual({ status: 200, body: `{"state":"${c.state}"}` });
      await waitUntilAsync(async () => !(await isListening(attempt.origin)));
      expect(await isListening(attempt.origin)).toBe(false);
    }
  });

  it('never reports success to a check finished after the attempt ended, and ignores late stage events', async () => {
    const stages: LosslessVerifyStage[] = [];
    const attempt = await startAttempt({ verifyTimeoutMs: 80, outcomeGraceMs: 500, onStage: (s) => stages.push(s) });
    await getStatus(attempt.relayUrl);
    await expect(attempt.run).rejects.toBeInstanceOf(VerificationTimeoutError);
    const before = [...stages];

    const late = await getStatus(`${attempt.callbackUrl}?grant=gr_late`);
    expect(late.status).toBe(410);
    expect(late.body).not.toContain('인증을 마쳤어요');
    expect((await getStatus(`${attempt.origin}/status?t=${attempt.token}&event=popup_closed`)).status).toBe(404);
    expect(stages).toEqual(before);
    expect(attempt.grants).toEqual([]);
  });

  it('closes after the grace period when the tab never asks, and at once when no tab is open', async () => {
    const silentTab = await startAttempt({ verifyTimeoutMs: 50, outcomeGraceMs: 150 });
    await getStatus(silentTab.relayUrl);
    await expect(silentTab.run).rejects.toBeInstanceOf(VerificationTimeoutError);
    await waitUntilAsync(async () => !(await isListening(silentTab.origin)));
    expect(await isListening(silentTab.origin)).toBe(false);

    const noTab = await startAttempt({ verifyTimeoutMs: 50, outcomeGraceMs: 60_000 });
    await expect(noTab.run).rejects.toBeInstanceOf(VerificationTimeoutError);
    expect(await isListening(noTab.origin)).toBe(false);

    const closedTab = await startAttempt({ verifyTimeoutMs: 80, outcomeGraceMs: 60_000 });
    await getStatus(closedTab.relayUrl);
    await getStatus(`${closedTab.origin}/status?t=${closedTab.token}&event=tab_closed&p=1`);
    await expect(closedTab.run).rejects.toBeInstanceOf(VerificationTimeoutError);
    expect(await isListening(closedTab.origin)).toBe(false);
  });

  it('starts the next attempt on the same port without a delay right after a cancel', async () => {
    const preferredPort = await freePort();
    const abort = new AbortController();
    const first = await startAttempt({ preferredPort, signal: abort.signal, outcomeGraceMs: 2_000 });
    await getStatus(first.relayUrl);

    // Same tick as LosslessManager.cancelProvider(): abort, then start the next provider.
    abort.abort();
    const sleep = vi.fn(async () => {});
    const nextAbort = new AbortController();
    const second = await startAttempt({ preferredPort, sleep, signal: nextAbort.signal, outcomeGraceMs: 2_000 });
    expect(second.port).toBe(preferredPort);
    expect(sleep).not.toHaveBeenCalled();

    // The second attempt ends without a tab, but its server stays until the first tab has heard.
    nextAbort.abort();
    await expect(second.run).rejects.toBeInstanceOf(VerificationCancelledError);
    expect((await getStatus(first.pingUrl)).body).toBe('{"state":"cancelled"}');
    await waitUntilAsync(async () => !(await isListening(first.origin)));
    expect(await isListening(first.origin)).toBe(false);
  });

  it('tells every open guide tab before closing', async () => {
    const attempt = await startAttempt({ verifyTimeoutMs: 100, outcomeGraceMs: 60_000 });
    await getStatus(attempt.relayUrl);
    await getStatus(attempt.relayUrl);
    await expect(attempt.run).rejects.toBeInstanceOf(VerificationTimeoutError);
    expect((await getStatus(attempt.pingUrl)).body).toBe('{"state":"timed_out"}');
    expect((await getStatus(attempt.pingUrl.replace('p=1', 'p=2'))).body).toBe('{"state":"timed_out"}');
    await waitUntilAsync(async () => !(await isListening(attempt.origin)));
    expect(await isListening(attempt.origin)).toBe(false);
  });

  it('releases every server at once when the app shuts down', async () => {
    const waiting = await startAttempt({ verifyTimeoutMs: 50, outcomeGraceMs: 60_000 });
    await getStatus(waiting.relayUrl);
    await expect(waiting.run).rejects.toBeInstanceOf(VerificationTimeoutError);
    expect(await isListening(waiting.origin)).toBe(true);

    const abort = new AbortController();
    const active = await startAttempt({ signal: abort.signal, outcomeGraceMs: 60_000 });
    await getStatus(active.relayUrl);
    abort.abort(new VerificationShutdownError());
    closeFinishedAttempts();
    await expect(active.run).rejects.toBeInstanceOf(VerificationCancelledError);
    expect(await isListening(waiting.origin)).toBe(false);
    expect(await isListening(active.origin)).toBe(false);
  });
});

describe('guide tab page', () => {
  it.each(['Tidal', 'Qobuz'])('opens the %s check as soon as the page loads, with nothing to press', async (label) => {
    const abort = new AbortController();
    const stages: LosslessVerifyStage[] = [];
    const attempt = await startAttempt({ label, signal: abort.signal, onStage: (s) => stages.push(s) });
    const tab = await openGuideTab(attempt.relayUrl);
    expect(tab.opened).toEqual(['https://api.zarz.moe/v2/challenge?id=guide']);
    expect(tab.status).toEqual({ textContent: '인증 창이 열렸어요. 열린 창에서 확인을 마쳐 주세요.', className: '' });
    expect(tab.button.hidden).toBe(true);
    expect(stages.at(-1)).toBe('WAITING_BROWSER');
    abort.abort();
    await tab.runUntil(() => tab.closeCalls > 0);
    expect(tab.openCalls).toBe(1);
  });

  it('finishes a redirect-mode success without a click or any warning', async () => {
    const attempt = await startAttempt();
    const tab = await openGuideTab(attempt.relayUrl);
    // The popup lands on the callback address and closes itself.
    await getStatus(`${attempt.callbackUrl}?grant=gr_redirect`);
    tab.popups[0]!.close();
    await tab.runUntil(() => tab.closeCalls > 0);
    await attempt.run;
    expect(tab.status.textContent).toContain('Tidal 인증을 마쳤어요');
    expect(tab.button.hidden).toBe(true);
    expect(tab.texts.filter((t) => t.warn)).toEqual([]);
  });

  it('keeps an address with markup in it inside the script, and opens it unchanged', async () => {
    const abort = new AbortController();
    const address = 'https://api.zarz.moe/v2/challenge?id=</script><script>window.close()</script><!--';
    const attempt = await startAttempt({ signal: abort.signal, fetchChallenge: async () => address });
    const html = await (await fetch(attempt.relayUrl)).text();
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/script/g)).toHaveLength(1);
    expect(html).toContain('\\u003c/script>');
    const tab = await openGuideTab(attempt.relayUrl);
    expect(tab.opened).toEqual([address]);
    abort.abort();
    await tab.runUntil(() => tab.closeCalls > 0);
  });

  it('still explains a popup that was closed before the check finished', async () => {
    const stages: LosslessVerifyStage[] = [];
    const abort = new AbortController();
    const attempt = await startAttempt({ signal: abort.signal, onStage: (s) => stages.push(s) });
    const tab = await openGuideTab(attempt.relayUrl);
    tab.popups[0]!.close();
    await tab.runUntil(() => stages.includes('POPUP_CLOSED'));
    expect(tab.status).toEqual({ textContent: expect.stringContaining('인증 창이 닫혔어요'), className: 'warn' });
    expect(tab.button.hidden).toBe(false);

    tab.click();
    expect(tab.openCalls).toBe(2);
    abort.abort();
    await tab.runUntil(() => tab.closeCalls > 0);
    expect(tab.popups[1]!.closed).toBe(true);
    expect(tab.status.textContent).toContain('취소');
    expect(tab.button.hidden).toBe(true);
  });

  it('shows the timeout and closes the open popup', async () => {
    const attempt = await startAttempt({ verifyTimeoutMs: 100 });
    const tab = await openGuideTab(attempt.relayUrl);
    await tab.runUntil(() => tab.closeCalls > 0);
    expect(tab.popups[0]!.closed).toBe(true);
    expect(tab.status.textContent).toContain('시간');
    expect(tab.button.hidden).toBe(true);
  });

  it.each([
    ['returns no window', true],
    ['returns a closed window', 'closed'],
    ['throws', 'throws'],
  ] as const)('asks to allow popups when the browser %s, and opens the check from the button', async (_how, blockPopups) => {
    const stages: LosslessVerifyStage[] = [];
    const attempt = await startAttempt({ onStage: (s) => stages.push(s) });
    const tab = await openGuideTab(attempt.relayUrl, { blockPopups });
    const blocked = {
      textContent: '브라우저에서 팝업이 차단됐어요. 주소창에서 팝업을 허용해 주시거나 아래 버튼으로 다시 열어 주세요.',
      className: 'warn',
    };
    expect(tab.openCalls).toBe(1);
    expect(tab.status).toEqual(blocked);
    expect(tab.button).toMatchObject({ hidden: false, textContent: '확인 창 열기' });
    await waitUntil(() => stages.includes('POPUP_BLOCKED'));
    expect(stages.at(-1)).toBe('POPUP_BLOCKED');

    // Still blocked: the notice stays, and is not mistaken for a window the user closed.
    tab.click();
    expect(tab.openCalls).toBe(2);
    await tab.runUntil(() => tab.texts.length >= 6);
    expect(tab.status).toEqual(blocked);
    expect(stages).not.toContain('POPUP_CLOSED');

    tab.allowPopups();
    tab.click();
    expect(tab.openCalls).toBe(3);
    expect(tab.status).toEqual({ textContent: expect.stringContaining('인증 창이 열렸어요'), className: '' });
    expect(tab.button.hidden).toBe(true);
    await waitUntil(() => stages.at(-1) === 'WAITING_BROWSER');
    expect(stages.at(-1)).toBe('WAITING_BROWSER');

    await getStatus(`${attempt.callbackUrl}?grant=gr_after_block`);
    await tab.runUntil(() => tab.closeCalls > 0);
    await attempt.run;
    expect(attempt.grants).toEqual(['gr_after_block']);
  });

  it('explains a blocked popup in English too', async () => {
    const abort = new AbortController();
    const attempt = await startAttempt({ signal: abort.signal, locale: 'en' });
    const tab = await openGuideTab(attempt.relayUrl, { blockPopups: true });
    expect(tab.status.textContent).toContain('Allow popups');
    expect(tab.button).toMatchObject({ hidden: false, textContent: 'Open the check' });
    abort.abort();
    await tab.runUntil(() => tab.closeCalls > 0);
  });

  it('offers to resend when the message-mode save request fails', async () => {
    const attempt = await startAttempt();
    const tab = await openGuideTab(attempt.relayUrl);
    tab.failPosts = 1;
    tab.postGrant('gr_message');
    expect(tab.popups[0]!.closed).toBe(true);
    await tab.runUntil(() => tab.status.className === 'warn');
    expect(tab.button).toMatchObject({ hidden: false, textContent: '다시 보내기' });

    tab.click();
    await tab.runUntil(() => tab.closeCalls > 0);
    await attempt.run;
    expect(attempt.grants).toEqual(['gr_message']);
    expect(tab.openCalls).toBe(1);
    expect(tab.status).toEqual({ textContent: expect.stringContaining('Tidal 인증을 마쳤어요'), className: '' });
  });

  it('says the connection is lost once the app is gone', async () => {
    const abort = new AbortController();
    const attempt = await startAttempt({ signal: abort.signal });
    const tab = await openGuideTab(attempt.relayUrl);
    abort.abort(new VerificationShutdownError());
    await tab.runUntil(() => tab.status.className === 'warn');
    expect(tab.status.textContent).toContain('연결이 끊겼어요');
    expect(tab.popups[0]!.closed).toBe(true);
  });
});

describe('LosslessConfigStore auth mode', () => {
  it('ignores a stored in-app mode and keeps the other settings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-authmode-'));
    try {
      const filePath = join(dir, 'griffin-lossless.json');
      const crypto: SafeStorageLike = {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      };
      writeFileSync(
        filePath,
        JSON.stringify({ version: 1, autoVerify: true, authMode: 'in-app', providers: { tidal: { enabled: true, priority: 0 } } }),
      );
      const store = new LosslessConfigStore({ filePath, crypto });
      expect(store.authMode).toBe('external');
      expect(store.autoVerify).toBe(true);
      expect(store.providerConfig('tidal').enabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LosslessManager VerifierQueue & expiry handling', () => {
  function createHarness(opts?: { isWindowFocused?: () => boolean; fetchImpl?: (url: string) => Promise<Response> }) {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-manager-'));
    const crypto: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new LosslessConfigStore({ filePath: join(dir, 'griffin-lossless.json'), crypto });
    const fakeFetch =
      opts?.fetchImpl ??
      (async (url: string) =>
        new Response(
          JSON.stringify(url.includes('/bootstrap') ? { code: 'VERIFY_REQUIRED' } : {}),
          { status: url.includes('/bootstrap') ? 403 : 404, headers: { 'Content-Type': 'application/json' } },
        ));
    const tidalSession = new ZarzSession({ appVersion: 'tidal-web@1.2.5', storage: store, fetchImpl: fakeFetch });
    const qobuzSession = new ZarzSession({ appVersion: 'qobuz-web@1.2.21', storage: store, fetchImpl: fakeFetch });
    const tidal = new TidalProvider({ session: tidalSession });
    const qobuz = new QobuzProvider({ session: qobuzSession });

    const runners: Array<{
      id: 'tidal' | 'qobuz';
      resolve: (v: { silent: boolean }) => void;
      reject: (e: unknown) => void;
      signal: AbortSignal;
      onStage: (s: LosslessVerifyStage) => void;
    }> = [];

    const manager = new LosslessManager({
      store,
      tidal,
      qobuz,
      verifyRunner: ({ provider, signal, onStage }) =>
        new Promise((resolve, reject) => {
          runners.push({ id: provider.id, resolve, reject, signal, onStage });
        }),
      openExternal: async () => {},
      copyText: () => true,
      isWindowFocused: opts?.isWindowFocused,
      checkIntervalMs: 60 * 60_000,
    });
    manager.start();

    return {
      dir,
      store,
      tidal,
      qobuz,
      runners,
      manager,
      cleanup: () => {
        manager.dispose();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it('queues Tidal (1/2) then Qobuz (2/2) on verifyAll and advances sequentially', async () => {
    const h = createHarness();
    try {
      h.manager.verifyAll();
      const first = h.manager.snapshot();
      expect(first.providers.tidal.enabled).toBe(true);
      expect(first.providers.qobuz.enabled).toBe(true);
      expect(first.pending?.providerId).toBe('tidal');
      expect(first.pending?.queueIndex).toBe(1);
      expect(first.pending?.queueTotal).toBe(2);

      // Complete Tidal -> queue advances to Qobuz (2/2)
      h.runners[0]!.resolve({ silent: false });
      await waitUntil(() => h.manager.snapshot().pending?.providerId === 'qobuz');
      const second = h.manager.snapshot();
      expect(second.pending?.queueIndex).toBe(2);
      expect(second.pending?.queueTotal).toBe(2);

      // Complete Qobuz -> pending clears
      h.runners[1]!.resolve({ silent: false });
      await waitUntil(() => h.manager.snapshot().pending === null);
      expect(h.manager.snapshot().pending).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('suppresses cancelled providers from auto-verify until requested manually and switches off when autoVerify is false', () => {
    const h = createHarness();
    try {
      h.manager.setAutoVerify(true);
      h.manager.setEnabled('tidal', true);
      expect(h.manager.snapshot().pending?.providerId).toBe('tidal');

      const cancelled = h.manager.cancelVerify(true);
      expect(cancelled).toContain('tidal');
      expect(h.manager.isSuppressed('tidal')).toBe(true);
      // autoVerify=true keeps switch enabled, but onWindowFocus must respect suppression
      expect(h.manager.snapshot().providers.tidal.enabled).toBe(true);
      h.manager.onWindowFocus();
      expect(h.manager.snapshot().pending).toBeNull();

      // With autoVerify=false, cancelling turns off unverified provider
      h.manager.setAutoVerify(false);
      h.manager.request('tidal', true);
      expect(h.manager.snapshot().pending?.providerId).toBe('tidal');
      h.manager.cancelVerify(true);
      expect(h.manager.snapshot().providers.tidal.enabled).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('auto-disables provider and emits expiry notice on session loss when autoVerify is false', async () => {
    const h = createHarness();
    try {
      const notices: LosslessNotice[] = [];
      h.manager.onNotice((n) => notices.push(n));

      // Seed an enabled + verified Qobuz session, then simulate expiry
      h.store.write(
        'zarz_session_qobuz-web',
        JSON.stringify({
          install_id: 'i1',
          session_id: 's1',
          session_secret: 'k1',
          expires_at: '2099-01-01T00:00:00.000Z',
        }),
      );
      h.qobuz.session.reload();
      h.manager.setEnabled('qobuz', true);
      expect(h.manager.snapshot().providers.qobuz.enabled).toBe(true);

      h.store.write(
        'zarz_session_qobuz-web',
        JSON.stringify({
          install_id: 'i1',
          session_id: 's1',
          session_secret: 'k1',
          expires_at: '2000-01-01T00:00:00.000Z',
        }),
      );
      h.qobuz.session.reload();

      await vi.waitFor(() => {
        expect(h.manager.snapshot().providers.qobuz.enabled).toBe(false);
      });
      expect(notices.some((n) => n.kind === 'expired' && n.providerId === 'qobuz')).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('P2-2: starts auto-verify on session loss only when focused, nothing pending, and not suppressed', async () => {
    let focused = true;
    let releaseBootstrap!: () => void;
    const bootstrapGate = new Promise<void>((r) => {
      releaseBootstrap = r;
    });
    const h = createHarness({
      isWindowFocused: () => focused,
      fetchImpl: async (url) => {
        if (url.includes('/bootstrap')) {
          await bootstrapGate;
          return new Response(JSON.stringify({ challenge_id: 'ch_1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      },
    });
    try {
      h.manager.setAutoVerify(true);
      h.store.write(
        'zarz_session_qobuz-web',
        JSON.stringify({ install_id: 'i1', session_id: 's1', session_secret: 'k1', expires_at: '2000-01-01T00:00:00.000Z' }),
      );
      h.store.setProviderEnabled('qobuz', true);
      h.qobuz.session.reload();
      // Window focus arrives BEFORE async /bootstrap finishes -> still verified, skipped
      h.manager.onWindowFocus();
      expect(h.runners).toHaveLength(0);

      // Now /bootstrap returns challenge -> handleSessionLost triggers verification once while focused
      releaseBootstrap();
      await vi.waitFor(() => expect(h.runners).toHaveLength(1));
      expect(h.runners[0]!.id).toBe('qobuz');
      expect(h.manager.snapshot().pending?.providerId).toBe('qobuz');

      // User cancels -> suppressed; subsequent loss must not re-open
      h.manager.cancelVerify(true);
      expect(h.manager.isSuppressed('qobuz')).toBe(true);
      h.store.write(
        'zarz_session_qobuz-web',
        JSON.stringify({ install_id: 'i1', session_id: 's2', session_secret: 'k2', expires_at: '2000-01-01T00:00:00.000Z' }),
      );
      h.qobuz.session.reload();
      await vi.waitFor(() => expect(h.qobuz.session.verified).toBe(false));
      expect(h.runners).toHaveLength(1);

      // Unfocused window must NOT start verification on loss
      focused = false;
      h.store.write(
        'zarz_session_tidal-web',
        JSON.stringify({ install_id: 'i2', session_id: 't1', session_secret: 'tk1', expires_at: '2000-01-01T00:00:00.000Z' }),
      );
      h.store.setProviderEnabled('tidal', true);
      h.tidal.session.reload();
      await vi.waitFor(() => expect(h.tidal.session.verified).toBe(false));
      expect(h.runners).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('P3-5: allows manual verification when a held session is pastEnd (e.g. HTML 403), while blocking auto-verify', async () => {
    const h = createHarness({
      isWindowFocused: () => true,
      fetchImpl: async () => new Response('<html>403</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
    });
    try {
      h.manager.setAutoVerify(true);
      h.store.setProviderEnabled('qobuz', true);
      h.store.write(
        'zarz_session_qobuz-web',
        JSON.stringify({ install_id: 'i1', session_id: 's1', session_secret: 'k1', expires_at: '2000-01-01T00:00:00.000Z' }),
      );
      h.qobuz.session.reload();
      await new Promise((r) => setTimeout(r, 20));
      const snap = h.manager.snapshot();
      expect(snap.providers.qobuz.verified).toBe(true);
      expect(snap.providers.qobuz.pastEnd).toBe(true);

      // Auto-verify must NOT start while held session is awaiting silent re-grant
      h.manager.request('qobuz', false);
      expect(h.runners).toHaveLength(0);

      // Manual verify MUST start so user can recover from stuck HTML 403 / 3xx
      h.manager.request('qobuz', true);
      expect(h.runners).toHaveLength(1);
      expect(h.runners[0]!.id).toBe('qobuz');
    } finally {
      h.cleanup();
    }
  });

  it('ignores stale callbacks from superseded attempts via monotonic attemptId guard', async () => {
    const h = createHarness();
    try {
      h.manager.setEnabled('tidal', true);
      const firstAttemptId = h.manager.snapshot().pending?.attemptId;
      const firstRunner = h.runners[0]!;

      // Cancel and start a fresh attempt -> attemptId increments
      h.manager.cancelVerify(false);
      h.manager.request('tidal', true);
      const secondAttemptId = h.manager.snapshot().pending?.attemptId;
      expect(secondAttemptId).toBeGreaterThan(firstAttemptId!);

      // Stale stage/resolution from the cancelled first runner must NOT touch the active attempt
      firstRunner.onStage('POPUP_BLOCKED');
      firstRunner.resolve({ silent: false });
      await new Promise((r) => setTimeout(r, 20));

      expect(h.manager.snapshot().pending?.attemptId).toBe(secondAttemptId);
      expect(h.manager.snapshot().pending?.stage).toBe('PREPARING');
    } finally {
      h.cleanup();
    }
  });

  it('attempts captcha-free renewNow() on pre-expiry reminder before emitting expiring notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-reminder-'));
    try {
      const crypto: SafeStorageLike = {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      };
      const store = new LosslessConfigStore({ filePath: join(dir, 'griffin-lossless.json'), crypto });
      const nowMs = Date.parse('2026-12-17T10:00:00.000Z');
      // Session expires in 30.001 min (so lead=30 fires in ~60ms)
      const expiresAt = new Date(nowMs + 30 * 60_000 + 60).toISOString();
      store.write(
        'zarz_session_tidal-web',
        JSON.stringify({ install_id: 'i', session_id: 's', session_secret: 'k', expires_at: expiresAt }),
      );
      store.setProviderEnabled('tidal', true);

      let refreshAttempted = false;
      const failingFetch = vi.fn(async () => {
        refreshAttempted = true;
        return new Response(JSON.stringify({ error: 'nope' }), { status: 500 });
      });

      const tidalSession = new ZarzSession({
        appVersion: 'tidal-web@1.2.5',
        storage: store,
        fetchImpl: failingFetch,
        now: () => nowMs,
      });
      const qobuzSession = new ZarzSession({ appVersion: 'qobuz-web@1.2.21', storage: store, now: () => nowMs });
      const manager = new LosslessManager({
        store,
        tidal: new TidalProvider({ session: tidalSession }),
        qobuz: new QobuzProvider({ session: qobuzSession }),
        verifyRunner: async () => ({ silent: true }),
        openExternal: async () => {},
        copyText: () => true,
        now: () => nowMs,
        checkIntervalMs: 60 * 60_000,
        reminderLeadsMinutes: [30],
      });
      const notices: LosslessNotice[] = [];
      manager.onNotice((n) => notices.push(n));
      manager.start();

      try {
        await waitUntil(() => notices.some((n) => n.kind === 'expiring'), 2_000);
        expect(refreshAttempted).toBe(true);
        expect(notices.some((n) => n.kind === 'expiring' && n.providerId === 'tidal')).toBe(true);
      } finally {
        manager.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes disabled providers from the 5-minute watcher and sanitizes search/stream IPC errors (P1-4, P1-5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-watcher-'));
    try {
      const crypto: SafeStorageLike = {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      };
      const store = new LosslessConfigStore({ filePath: join(dir, 'griffin-lossless.json'), crypto });
      const nowMs = Date.parse('2026-12-17T11:30:00.000Z');
      const soonExpiry = new Date(nowMs + 20 * 60_000).toISOString();

      // Seed both Tidal (disabled) and Qobuz (enabled) within 1h refresh window
      store.write(
        'zarz_session_tidal-web',
        JSON.stringify({ install_id: 'i1', session_id: 's1', session_secret: 'k1', expires_at: soonExpiry }),
      );
      store.write(
        'zarz_session_qobuz-web',
        JSON.stringify({ install_id: 'i2', session_id: 's2', session_secret: 'k2', expires_at: soonExpiry }),
      );
      store.setProviderEnabled('tidal', false);
      store.setProviderEnabled('qobuz', true);

      const tidalRefreshCalls: string[] = [];
      const qobuzRefreshCalls: string[] = [];

      const tidalSession = new ZarzSession({
        appVersion: 'tidal-web@1.2.5',
        storage: store,
        now: () => nowMs,
        fetchImpl: async (url) => {
          tidalRefreshCalls.push(url);
          return new Response(JSON.stringify({ expires_at: '2099-01-01T00:00:00.000Z' }), { status: 200 });
        },
      });
      const qobuzSession = new ZarzSession({
        appVersion: 'qobuz-web@1.2.21',
        storage: store,
        now: () => nowMs,
        fetchImpl: async (url) => {
          if (url.endsWith('/session/refresh')) {
            qobuzRefreshCalls.push(url);
            return new Response(JSON.stringify({ expires_at: '2099-01-01T00:00:00.000Z' }), { status: 200 });
          }
          return new Response(
            JSON.stringify({ error: 'RAW_SENSITIVE_UPSTREAM_TEXT_SECRET' }),
            { status: 500 },
          );
        },
      });

      const manager = new LosslessManager({
        store,
        tidal: new TidalProvider({ session: tidalSession }),
        qobuz: new QobuzProvider({ session: qobuzSession }),
        verifyRunner: async () => ({ silent: true }),
        openExternal: async () => {},
        copyText: () => true,
        now: () => nowMs,
        checkIntervalMs: 30,
      });
      manager.start();

      try {
        await waitUntil(() => qobuzRefreshCalls.length > 0, 1_000);
        // Disabled Tidal must NEVER be refreshed by the background watcher
        expect(tidalRefreshCalls).toHaveLength(0);
        expect(qobuzRefreshCalls.length).toBeGreaterThanOrEqual(1);

        // Stream failure must throw sanitized code only, never raw upstream text
        let err: unknown;
        try {
          await manager.stream('qobuz', '999');
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('HTTP_500');
        expect((err as Error).message).not.toContain('RAW_SENSITIVE_UPSTREAM_TEXT_SECRET');
      } finally {
        manager.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
