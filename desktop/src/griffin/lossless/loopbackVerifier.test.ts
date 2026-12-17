import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createLoopbackServer,
  isAllowedVerifyUrl,
  runLoopbackVerification,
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
});

describe('LosslessManager VerifierQueue & expiry handling', () => {
  function createHarness() {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-manager-'));
    const crypto: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new LosslessConfigStore({ filePath: join(dir, 'griffin-lossless.json'), crypto });
    const tidalSession = new ZarzSession({ appVersion: 'tidal-web@1.2.5', storage: store });
    const qobuzSession = new ZarzSession({ appVersion: 'qobuz-web@1.2.21', storage: store });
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

  it('auto-disables provider and emits expiry notice on session loss when autoVerify is false', () => {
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

      expect(h.manager.snapshot().providers.qobuz.enabled).toBe(false);
      expect(notices.some((n) => n.kind === 'expired' && n.providerId === 'qobuz')).toBe(true);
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
});
