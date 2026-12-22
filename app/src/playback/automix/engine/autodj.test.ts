// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { AutoDJ, type AutomixHost } from './autodj';

const mixPositionAt = vi.hoisted(() => vi.fn((_plan: unknown, _times: unknown, side: 'out' | 'in') => (side === 'in' ? 4 : 96)));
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

describe('AutoMix handing over', () => {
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
