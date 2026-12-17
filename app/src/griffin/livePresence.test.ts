// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '@/config';
import { startLivePresence } from '@/playback/livePresence';

describe('Griffin live presence default', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps live presence ping disabled by default and sends no requests', () => {
    expect(config.livePresenceEnabled).toBe(false);
    expect(config.partyServerUrl).toBe('https://griffin-music.party');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const stop = startLivePresence();
    stop();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
