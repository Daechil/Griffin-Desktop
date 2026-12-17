// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMusicClient: vi.fn(),
  searchMusicSongsWithSignal: vi.fn(),
  bridgeCall: vi.fn(),
}));

vi.mock('@/playback/youtube/innertube', () => ({
  getInnertube: vi.fn(),
  getSignedInnertube: vi.fn(),
  getMusicClient: (...args: unknown[]) => mocks.getMusicClient(...args),
  searchMusicSongsWithSignal: (...args: unknown[]) => mocks.searchMusicSongsWithSignal(...args),
}));

vi.mock('@/extension/bridge', () => ({
  getBridge: () => ({
    call: (...args: unknown[]) => mocks.bridgeCall(...args),
  }),
}));

import { fetchAudioVersion, searchSongs } from './api';
import { lyricsGet } from '@/lyrics/http';

describe('api.ts & lyrics/http.ts regressions (P1-5 / A4, P2-4 / B6)', () => {
  afterEach(() => {
    mocks.getMusicClient.mockReset();
    mocks.searchMusicSongsWithSignal.mockReset();
    mocks.bridgeCall.mockReset();
    vi.restoreAllMocks();
  });

  it('rejects conflicting explicit official pairs in fetchAudioVersion and preserves null when badges are absent (P1-5 / A4)', async () => {
    const getUpNext = vi.fn(async (_id: string, automix: boolean): Promise<{ contents: unknown[] }> => {
      if (automix) {
        return {
          contents: [
            {
              type: 'PlaylistPanelVideoWrapper',
              primary: {
                type: 'PlaylistPanelVideo',
                video_id: 'mv-exp-1',
                title: { toString: () => 'Track E' },
                artists: [{ name: 'Artist E' }],
                duration: { seconds: 180 },
                badges: [{ icon_type: 'MUSIC_EXPLICIT_BADGE' }],
              },
              counterpart: [
                {
                  type: 'PlaylistPanelVideo',
                  video_id: 'song-clean-1',
                  title: { toString: () => 'Track E' },
                  artists: [{ name: 'Artist E' }],
                  album: { name: 'Album E', id: 'MPREb_1' },
                  duration: { seconds: 180 },
                  badges: [],
                },
              ],
            },
          ],
        };
      }
      return { contents: [] };
    });
    mocks.getMusicClient.mockResolvedValue({ music: { getUpNext, search: vi.fn().mockResolvedValue({ songs: null }) } });

    // Source is explicit (true) while official counterpart is clean (false) -> must reject!
    expect(await fetchAudioVersion('mv-exp-1', true)).toBeNull();
    // Even without explicit arg, source cut's own EXPLICIT badge conflicts with clean counterpart -> must reject!
    expect(await fetchAudioVersion('mv-exp-1')).toBeNull();

    // When badges field is omitted (undefined), explicit is preserved as null (unknown) and allowed to pair
    getUpNext.mockImplementationOnce(async () => ({
      contents: [
        {
          type: 'PlaylistPanelVideoWrapper',
          primary: {
            type: 'PlaylistPanelVideo',
            video_id: 'mv-unknown-1',
            title: { toString: () => 'Track U' },
            artists: [{ name: 'Artist U' }],
            duration: { seconds: 180 },
          },
          counterpart: [
            {
              type: 'PlaylistPanelVideo',
              video_id: 'song-unknown-1',
              title: { toString: () => 'Track U' },
              artists: [{ name: 'Artist U' }],
              album: { name: 'Album U', id: 'MPREb_2' },
              duration: { seconds: 180 },
            },
          ],
        },
      ],
    }));

    const matched = await fetchAudioVersion('mv-unknown-1', null);
    expect(matched?.videoId).toBe('song-unknown-1');
    expect(matched?.explicit).toBeNull();
  });

  it('forwards AbortSignal to underlying search call and throws AbortError/TimeoutError instead of returning [] (P2-4 / B6)', async () => {
    const ytStub = { session: { api_key: 'k', context: { client: {} } }, actions: {}, music: { search: vi.fn() } };
    mocks.getMusicClient.mockResolvedValue(ytStub);

    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    mocks.searchMusicSongsWithSignal.mockImplementation((_yt: unknown, _q: string, sig: AbortSignal) => {
      capturedSignal = sig;
      return new Promise((_resolve, reject) => {
        sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });

    const pending = searchSongs('밤편지 아이유', controller.signal);
    await vi.waitFor(() => expect(capturedSignal).toBe(controller.signal));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(ytStub.music.search).not.toHaveBeenCalled();

    // Already-aborted TimeoutError signal throws immediately without starting client
    const timedOut = AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
    await expect(searchSongs('밤편지', timedOut)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('passes AbortSignal into extension bridge.call for both route=extension and CORS fallback in lyricsGet (P2-4 / B6)', async () => {
    const c1 = new AbortController();
    mocks.bridgeCall.mockResolvedValueOnce({ status: 200, body: 'ok-ext', bodyEncoding: 'utf8' });

    const body1 = await lyricsGet('https://music.apple.com/test', { route: 'extension', signal: c1.signal });
    expect(body1).toBe('ok-ext');
    expect(mocks.bridgeCall).toHaveBeenCalledWith(
      'lyrics.fetch',
      { url: 'https://music.apple.com/test' },
      expect.objectContaining({ signal: c1.signal }),
    );

    // Direct fetch CORS TypeError fallback must also pass a combined AbortSignal to bridge.call
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mocks.bridgeCall.mockResolvedValueOnce({ status: 200, body: 'ok-fallback', bodyEncoding: 'utf8' });
    const c2 = new AbortController();
    const body2 = await lyricsGet('https://itunes.apple.com/search?term=test', { route: 'direct', signal: c2.signal });
    expect(body2).toBe('ok-fallback');
    const fallbackOpts = mocks.bridgeCall.mock.calls[1]?.[2] as { signal?: AbortSignal } | undefined;
    expect(fallbackOpts?.signal).toBeInstanceOf(AbortSignal);
  });
});
