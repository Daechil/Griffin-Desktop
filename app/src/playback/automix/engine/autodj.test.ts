// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { AutoDJ, type AutomixHost } from './autodj';

const mixPositionAt = vi.hoisted(() => vi.fn((_plan: unknown, _times: unknown, side: 'out' | 'in') => (side === 'in' ? 4 : 96)));
const audioBytes = vi.hoisted(() => vi.fn());
vi.mock('../analysis/analyzer', () => ({ analyzer: { audioBytes, get: () => null } }));
vi.mock('./loopMix', async (original) => ({ ...(await original<typeof import('./loopMix')>()), mixPositionAt }));

/** A blend from one deck to the other, past its midpoint, whose hand-over the player answers with [accepts]. */
function blending(accepts: boolean) {
  const deck = () => ({ cancel: vi.fn() });
  const [from, to] = [deck(), deck()];
  const handoff = vi.fn(() => accepts);
  const dj = new AutoDJ({ ctx: { currentTime: 7 }, handoff } as unknown as AutomixHost);
  Object.assign(dj, { state: 'scheduled', plan: { t0: 0, durationSec: 12 }, blend: { from, to, handedOff: false } });
  return { dj, from, to, handoff, tick: () => (dj as unknown as { tick(): Promise<void> }).tick() };
}

// GRIFFIN: the mix loop runs every second.
describe('a loop mix that can’t be prepared', () => {
  const pair = (next: string) => [{ fileKey: 'a', gridConfidence: 1, durationSec: 200 }, { fileKey: next, gridConfidence: 1, durationSec: 200 }];

  it('asks for the songs’ audio twice at most, half a minute apart', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    audioBytes.mockReset().mockRejectedValue(new Error('audio fetch HTTP 403 at byte 0'));
    const dj = new AutoDJ({ ctx: {}, loopDecks: async () => [], sungSpans: async () => null } as unknown as AutomixHost);
    const prepare = (next: string) => (dj as unknown as { prepareLoopMix(...of: unknown[]): Promise<void> }).prepareLoopMix(...pair(next));
    const run = async (seconds: number, next = 'b') => {
      audioBytes.mockClear();
      for (let s = 0; s < seconds; s++, now += 1000) await prepare(next);
      return audioBytes.mock.calls.length;
    };
    expect(await run(29)).toBe(2);
    expect(await run(29)).toBe(2);
    expect(await run(100)).toBe(0);
    // Another next song is a new pair.
    expect(await run(1, 'c')).toBe(2);
    clock.mockRestore();
    vi.restoreAllMocks();
  });
});

describe('AutoMix handing over', () => {
  // GRIFFIN: the song in front may change its source from here on.
  it('says it has finished once it no longer counts as mixing', async () => {
    const deck = () => ({ cancel: vi.fn(), unfollow: vi.fn() });
    let mixing: boolean | null = null;
    const host = { ctx: { currentTime: 20 }, handoff: () => true, finished: () => (mixing = dj.mixing) };
    const dj: AutoDJ = new AutoDJ(host as unknown as AutomixHost);
    Object.assign(dj, { state: 'scheduled', plan: { t0: 0, durationSec: 12 }, blend: { from: deck(), to: deck(), handedOff: true } });
    (dj as unknown as { completeTransition(): void }).completeTransition();
    expect(mixing).toBe(false);
  });

  it('drops the mix when the queue has moved on, without failing', async () => {
    const { dj, from, to, tick } = blending(false);
    await tick();
    expect(dj.mixing).toBe(false);
    expect(from.cancel).toHaveBeenCalled();
    expect(to.cancel).toHaveBeenCalled();
    expect(dj.snapshot.state).toBe('playing');
  });

  it('says whether an early hand-over took place, so the player can move on itself', () => {
    expect(blending(false).dj.forceHandoff()).toBe(false);
    const { dj, handoff } = blending(true);
    expect(dj.forceHandoff()).toBe(true);
    expect(dj.mixing).toBe(true);
    expect(dj.forceHandoff()).toBe(false);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('knows a song mixed into itself by the side in front', () => {
    const { dj } = blending(true);
    Object.assign(dj, { loopPlan: { out: { key: 'a' }, in: { key: 'a' } }, loopTimes: {} });
    expect(dj.mixPlayhead('a')).toBe(96);
    dj.forceHandoff();
    expect(dj.mixPlayhead('a')).toBe(4);
    expect(dj.mixPlayhead('b')).toBeNull();
  });
});
