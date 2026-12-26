import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  VerificationCancelledError,
  VerificationTimeoutError,
  VerificationWindowClosedError,
  createLoopbackServer,
  isAllowedVerifyUrl,
  runLoopbackVerification,
  type InAppWindowOptions,
  type LosslessVerifyStage,
  type LoopbackVerificationOptions,
} from './loopbackVerifier';
import { LosslessManager, type LosslessNotice } from './losslessManager';
import { QobuzProvider, TidalProvider } from './losslessProviders';
import { LosslessConfigStore, type LosslessAuthMode, type SafeStorageLike } from './losslessStore';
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

  describe('in-app window lifecycle', () => {
    async function start(overrides: Partial<LoopbackVerificationOptions> = {}) {
      const opened = deferred<InAppWindowOptions>();
      const close = vi.fn();
      const run = runLoopbackVerification({
        label: 'Tidal',
        preferredPort: 0,
        authMode: 'in-app',
        fetchChallenge: async () => 'https://api.zarz.moe/v2/challenge?id=in-app',
        completeGrant: async () => {},
        openBrowser: async () => {},
        openInAppWindow: (opts) => {
          opened.resolve(opts);
          return { close };
        },
        ...overrides,
      });
      run.catch(() => {});
      return { run, close, win: await opened.promise };
    }
    const expectServerGone = (callbackUrl: string) => expect(fetch(callbackUrl)).rejects.toThrow();

    it('closes the window before the exchange when the grant arrives over the loopback server', async () => {
      const exchange = deferred<void>();
      const { run, close, win } = await start({ completeGrant: () => exchange.promise });
      expect((await getStatus(`${win.callbackUrl}?grant=gr_http`)).status).toBe(200);
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      exchange.resolve();
      await expect(run).resolves.toEqual({ silent: false });
      expect(close).toHaveBeenCalledTimes(1);
      await expectServerGone(win.callbackUrl);
    });

    it('closes window and server on cancel', async () => {
      const controller = new AbortController();
      const { run, close, win } = await start({ signal: controller.signal });
      controller.abort();
      await expect(run).rejects.toBeInstanceOf(VerificationCancelledError);
      expect(close).toHaveBeenCalledTimes(1);
      await expectServerGone(win.callbackUrl);
    });

    it('closes window and server on timeout', async () => {
      const { run, close, win } = await start({ verifyTimeoutMs: 30 });
      await expect(run).rejects.toBeInstanceOf(VerificationTimeoutError);
      expect(close).toHaveBeenCalledTimes(1);
      await expectServerGone(win.callbackUrl);
    });

    it('ends the attempt and closes the server when the user closes the window', async () => {
      const { run, win } = await start();
      win.onClosed();
      await expect(run).rejects.toBeInstanceOf(VerificationWindowClosedError);
      await expectServerGone(win.callbackUrl);
    });

    it('fails instead of hanging when the window cannot be opened, and reports a launch fallback', async () => {
      const base = {
        label: 'Tidal',
        preferredPort: 0,
        fetchChallenge: async () => 'https://api.zarz.moe/v2/challenge?id=x',
        completeGrant: async () => {},
      };
      await expect(
        runLoopbackVerification({
          ...base,
          authMode: 'in-app',
          openBrowser: async () => {},
          openInAppWindow: () => {
            throw new Error('no window');
          },
        }),
      ).rejects.toThrow('VERIFY_WINDOW_LOAD_FAILED');

      const onInAppWindow = vi.fn();
      const { run, win } = await start({
        authMode: 'external',
        openBrowser: async () => {
          throw new Error('no default browser');
        },
        onInAppWindow,
      });
      await vi.waitFor(() => expect(onInAppWindow).toHaveBeenCalledTimes(1));
      win.onGrant('gr_fallback');
      await expect(run).resolves.toEqual({ silent: false });
    });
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

describe('LosslessConfigStore auth mode', () => {
  const crypto: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };

  function withFile(run: (filePath: string, load: () => LosslessConfigStore) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-authmode-'));
    try {
      const filePath = join(dir, 'griffin-lossless.json');
      run(filePath, () => new LosslessConfigStore({ filePath, crypto }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('defaults to the external browser on a fresh install', () => {
    withFile((_filePath, load) => expect(load().authMode).toBe('external'));
  });

  it.each([
    ['external', {}],
    ['in-app', {}],
    ['in-app', { authModeChosen: false }],
  ])('reads an unchosen %s (%o) as external and keeps everything else', (authMode, marker) => {
    withFile((filePath, load) => {
      const record = { sealed: true, data: 'c2VhbGVk' };
      const muzoKeys = { m1: { sealed: true, data: 'a2V5' } };
      const legacy = {
        version: 1,
        autoVerify: true,
        authMode,
        providers: { tidal: { enabled: true, priority: 0, record }, qobuz: { enabled: false, priority: 1 } },
        muzoKeys,
      };
      writeFileSync(filePath, JSON.stringify({ ...legacy, ...marker }));
      const store = load();
      expect(store.authMode).toBe('external');
      store.setAutoVerify(false);
      expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ ...legacy, autoVerify: false, authMode: 'external' });
      expect(load().authMode).toBe('external');
    });
  });

  it.each([
    ['in-app', 'external'],
    ['external', 'in-app'],
  ] as const)('keeps an explicit choice of %s across reloads and unrelated writes', (chosen, other) => {
    withFile((filePath, load) => {
      writeFileSync(filePath, JSON.stringify({ version: 1, authMode: chosen }));
      load().setAuthMode(chosen);
      expect(load().authMode).toBe(chosen);

      const store = load();
      store.saveMuzoKey('m1', 'mz_auth_mode_1234');
      store.deleteMuzoKey('m1');
      store.setProviderEnabled('tidal', true);
      expect(load().authMode).toBe(chosen);

      load().setAuthMode(other);
      expect(load().authMode).toBe(other);
    });
  });
});

describe('LosslessManager VerifierQueue & expiry handling', () => {
  function createHarness(opts?: { bringToFront?: () => void; isWindowFocused?: () => boolean; fetchImpl?: (url: string) => Promise<Response> }) {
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
      authMode: LosslessAuthMode;
      onInAppWindow: () => void;
      onRelayReady: (url: string) => void;
    }> = [];

    const manager = new LosslessManager({
      store,
      tidal,
      qobuz,
      verifyRunner: ({ provider, authMode, signal, onRelayReady, onInAppWindow, onStage }) =>
        new Promise((resolve, reject) => {
          runners.push({ id: provider.id, resolve, reject, signal, onStage, authMode, onInAppWindow, onRelayReady });
        }),
      openExternal: async () => {},
      copyText: () => true,
      bringToFront: opts?.bringToFront,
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

  it('verifies in the external browser by default and in the app window only once chosen', () => {
    const h = createHarness();
    try {
      h.manager.request('tidal', true);
      expect(h.runners[0]!.authMode).toBe('external');
      expect(h.manager.snapshot()).toMatchObject({ authMode: 'external', pending: { authMode: 'external' } });
      h.manager.cancelVerify(false);

      h.manager.setAuthMode('in-app');
      h.manager.request('tidal', true);
      expect(h.runners[1]!.authMode).toBe('in-app');
      h.manager.cancelVerify(false);

      h.manager.setAuthMode('external');
      h.manager.request('tidal', true);
      expect(h.runners[2]!.authMode).toBe('external');
    } finally {
      h.cleanup();
    }
  });

  it('reopenBrowser cancels the in-app attempt and moves only the current batch to the external browser', async () => {
    const h = createHarness();
    try {
      h.manager.setAuthMode('in-app');
      h.manager.verifyAll();
      expect(h.runners[0]!.authMode).toBe('in-app');
      expect(h.manager.snapshot().pending?.authMode).toBe('in-app');

      expect(await h.manager.reopenBrowser()).toBe(true);
      expect(h.runners[0]!.signal.aborted).toBe(true);
      expect(h.runners[1]).toMatchObject({ id: 'tidal', authMode: 'external' });
      expect(h.manager.snapshot().pending).toMatchObject({ authMode: 'external', queueIndex: 1, queueTotal: 2 });
      expect(h.manager.snapshot().authMode).toBe('in-app');

      // Retry and the next provider stay in the browser; a later batch is back in the app window.
      h.runners[1]!.reject(new Error('boom'));
      await waitUntil(() => h.manager.snapshot().pending?.error != null);
      h.manager.retryCurrent();
      expect(h.runners[2]!.authMode).toBe('external');
      h.runners[2]!.resolve({ silent: false });
      await waitUntil(() => h.runners.length === 4);
      expect(h.runners[3]).toMatchObject({ id: 'qobuz', authMode: 'external' });
      h.manager.cancelVerify(false);
      h.manager.request('tidal', true);
      expect(h.runners[4]!.authMode).toBe('in-app');
    } finally {
      h.cleanup();
    }
  });

  it('reopenBrowser works after the user closed the window, but never drops a grant being exchanged', async () => {
    const h = createHarness();
    try {
      h.manager.setAuthMode('in-app');
      h.manager.setEnabled('tidal', true);
      h.runners[0]!.onStage('EXCHANGING');
      expect(await h.manager.reopenBrowser()).toBe(false);
      expect(h.runners[0]!.signal.aborted).toBe(false);

      h.runners[0]!.reject(new VerificationWindowClosedError());
      await waitUntil(() => h.manager.snapshot().pending?.error != null);
      expect(h.manager.snapshot().pending?.error).toContain('인증 창이 닫혔어요');
      expect(await h.manager.reopenBrowser()).toBe(true);
      expect(h.runners[1]!.authMode).toBe('external');

      // The browser failed to launch and the verifier fell back to the window: the dialog must know.
      h.runners[1]!.onInAppWindow();
      expect(h.manager.snapshot().pending?.authMode).toBe('in-app');
    } finally {
      h.cleanup();
    }
  });

  it('returns to the main window after an in-app check, before the next provider opens its window', async () => {
    const runnersWhenFocused: number[] = [];
    const h = createHarness({ bringToFront: () => runnersWhenFocused.push(h.runners.length) });
    try {
      h.manager.setAuthMode('in-app');
      h.manager.verifyAll();
      h.runners[0]!.onRelayReady('http://127.0.0.1:47291/?t=nonce');
      h.runners[0]!.resolve({ silent: false });
      await waitUntil(() => h.runners.length === 2);
      expect(runnersWhenFocused).toEqual([1]);
    } finally {
      h.cleanup();
    }
  });

  it('dispose() aborts the open verification so its window closes on quit', () => {
    const h = createHarness();
    h.manager.setAuthMode('in-app');
    h.manager.setEnabled('tidal', true);
    h.cleanup();
    expect(h.runners[0]!.signal.aborted).toBe(true);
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
