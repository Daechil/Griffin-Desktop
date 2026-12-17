import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_CHANNEL,
  BRIDGE_PROTOCOL,
  BridgeCallError,
  externalBridge,
  okResponse,
  relayBridge,
  type BridgeRequest,
} from './index';

describe('bridge client request-ID abort propagation (P2-4)', () => {
  afterEach(() => {
    delete (globalThis as { chrome?: unknown }).chrome;
    vi.restoreAllMocks();
  });

  it('sends bridge.cancel with original requestId on AbortSignal abort and timeout in relayBridge, never on normal settlement', async () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    const posted: BridgeRequest[] = [];

    const fakeWindow = {
      location: { origin: 'https://griffin.local' },
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.delete(fn),
      postMessage: (msg: unknown) => {
        posted.push(msg as BridgeRequest);
      },
    } as unknown as Window;

    const bridge = relayBridge(fakeWindow);

    // 1) AbortSignal aborts in-flight call -> rejects with AbortError & posts bridge.cancel(requestId)
    const ac = new AbortController();
    const pending1 = bridge.call('lyrics.fetch', { url: 'https://music.apple.com/test' }, { signal: ac.signal });
    expect(posted).toHaveLength(1);
    const req1 = posted[0]!;
    expect(req1.method).toBe('lyrics.fetch');

    ac.abort(new DOMException('User switched track', 'AbortError'));
    await expect(pending1).rejects.toMatchObject({ name: 'AbortError' });
    expect(posted).toHaveLength(2);
    expect(posted[1]).toMatchObject({
      channel: BRIDGE_CHANNEL,
      protocol: BRIDGE_PROTOCOL,
      direction: 'to-extension',
      method: 'bridge.cancel',
      params: { requestId: req1.id },
    });

    // 2) Timeout fires on in-flight call -> rejects with timeout & posts bridge.cancel(requestId)
    const pending2 = bridge.call('yt.fetch', { url: 'https://music.youtube.com/youtubei/v1/search', auth: true }, { timeoutMs: 25 });
    const req2 = posted[2]!;
    expect(req2.method).toBe('yt.fetch');
    await expect(pending2).rejects.toBeInstanceOf(BridgeCallError);
    expect(posted).toHaveLength(4);
    expect(posted[3]).toMatchObject({
      method: 'bridge.cancel',
      params: { requestId: req2.id },
    });

    // 3) Normal settlement -> MUST NOT send bridge.cancel
    const pending3 = bridge.call('ping', {});
    const req3 = posted[4]!;
    const reply = okResponse<'ping'>(req3.id, {
      version: '1.0.0',
      protocol: BRIDGE_PROTOCOL,
      browser: 'chromium',
      capabilities: ['yt', 'lyrics'],
    });
    for (const fn of listeners) {
      fn({ source: fakeWindow, origin: 'https://griffin.local', data: reply } as MessageEvent);
    }
    const result = await pending3;
    expect(result.version).toBe('1.0.0');
    expect(posted).toHaveLength(5);
  });

  it('sends bridge.cancel with original requestId on AbortSignal abort in externalBridge', async () => {
    const sent: BridgeRequest[] = [];
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: (_extId: string, msg: unknown, _cb: (resp: unknown) => void) => {
          sent.push(msg as BridgeRequest);
        },
      },
    };

    const bridge = externalBridge('ext-test-id')!;
    expect(bridge).not.toBeNull();

    const ac = new AbortController();
    const pending = bridge.call('yt.fetch', { url: 'https://music.youtube.com/youtubei/v1/search', auth: true }, { signal: ac.signal });
    expect(sent).toHaveLength(1);
    const req = sent[0]!;

    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      method: 'bridge.cancel',
      params: { requestId: req.id },
    });
  });
});
