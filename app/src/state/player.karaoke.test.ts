// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setKaraokeOn, useKaraoke } from '@/playback/karaoke/store';
import './player';

const session = vi.hoisted(() => ({ start: (): (() => void) => () => {} }));
vi.mock('@/playback/karaoke/session', () => ({ startKaraoke: () => session.start() }));

const unhandled: unknown[] = [];
const note = (reason: unknown) => void unhandled.push(reason);
/** Long enough for the session to load and Node to call a rejection unhandled. */
const settle = async () => {
  await import('@/playback/karaoke/session');
  await new Promise((r) => setTimeout(r, 20));
};

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', note);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  setKaraokeOn(false);
  await settle();
  process.off('unhandledRejection', note);
  vi.restoreAllMocks();
});

describe('Karaoke that cannot start', () => {
  beforeEach(() => {
    session.start = () => {
      throw new ReferenceError('Worker is not defined');
    };
  });

  it('says it failed, and leaves no error unhandled', async () => {
    setKaraokeOn(true);
    await settle();
    expect(useKaraoke.getState().status).toBe('failed');
    expect(unhandled).toEqual([]);
  });

  it('is off again once it is switched off, and can be tried again', async () => {
    setKaraokeOn(true);
    await settle();
    setKaraokeOn(false);
    expect(useKaraoke.getState().status).toBe('off');

    const stop = vi.fn();
    session.start = () => {
      useKaraoke.setState({ status: 'preparing' });
      return stop;
    };
    setKaraokeOn(true);
    await settle();
    expect(useKaraoke.getState().status).toBe('preparing');
    setKaraokeOn(false);
    expect(stop).toHaveBeenCalledOnce();
  });
});
