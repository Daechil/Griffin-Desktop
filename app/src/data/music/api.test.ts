// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Parser } from 'youtubei.js';

const mocks = vi.hoisted(() => ({
  getInnertube: vi.fn(),
  getMusicClient: vi.fn(),
  searchMusicSongsWithSignal: vi.fn(),
  bridgeCall: vi.fn(),
}));

vi.mock('@/playback/youtube/innertube', () => ({
  getInnertube: (...args: unknown[]) => mocks.getInnertube(...args),
  getSignedInnertube: vi.fn(),
  getMusicClient: (...args: unknown[]) => mocks.getMusicClient(...args),
  searchMusicSongsWithSignal: (...args: unknown[]) => mocks.searchMusicSongsWithSignal(...args),
}));

vi.mock('@/extension/bridge', () => ({
  getBridge: () => ({
    call: (...args: unknown[]) => mocks.bridgeCall(...args),
  }),
}));

import { extractRawPanelExplicitMap, fetchAudioVersion, fetchHome, fetchRadio, parseWebWatchQueue, searchSongs } from './api';
import { lyricsGet } from '@/lyrics/http';

describe('api.ts & lyrics/http.ts regressions (P1-5 / A4, P2-4 / B6)', () => {
  afterEach(() => {
    mocks.getInnertube.mockReset();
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

  it('preserves raw badge presence through real youtubei.js PlaylistPanelVideo parsing (omitted badges -> null, empty badges -> false, explicit badge -> true) (P2-1)', async () => {
    const buildRawNextPayload = (
      primaryBadges: unknown,
      hasPrimaryBadges: boolean,
      counterpartBadges: unknown,
      hasCounterpartBadges: boolean,
      primaryId: string,
      counterpartId: string,
    ) => {
      const primaryRow: Record<string, unknown> = {
        videoId: primaryId,
        title: { runs: [{ text: 'Midnight Track' }] },
        longBylineText: {
          runs: [
            { text: 'Artist P', navigationEndpoint: { browseEndpoint: { browseId: 'UCartistP' } } },
            { text: ' • ' },
            { text: '1M views' },
          ],
        },
        shortBylineText: { runs: [{ text: 'Artist P' }] },
        lengthText: { runs: [{ text: '3:00' }] },
        thumbnail: { thumbnails: [{ url: 'https://img.example/p.jpg', width: 544, height: 544 }] },
        navigationEndpoint: {
          watchEndpoint: {
            videoId: primaryId,
            watchEndpointMusicSupportedConfigs: {
              watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' },
            },
          },
        },
      };
      if (hasPrimaryBadges) primaryRow.badges = primaryBadges;

      const counterpartRow: Record<string, unknown> = {
        videoId: counterpartId,
        title: { runs: [{ text: 'Midnight Track' }] },
        longBylineText: {
          runs: [
            { text: 'Artist P', navigationEndpoint: { browseEndpoint: { browseId: 'UCartistP' } } },
            { text: ' • ' },
            { text: 'Album P', navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_P' } } },
            { text: ' • ' },
            { text: '2025' },
          ],
        },
        shortBylineText: { runs: [{ text: 'Artist P' }] },
        lengthText: { runs: [{ text: '3:00' }] },
        thumbnail: { thumbnails: [{ url: 'https://img.example/s.jpg', width: 544, height: 544 }] },
        navigationEndpoint: {
          watchEndpoint: {
            videoId: counterpartId,
            watchEndpointMusicSupportedConfigs: {
              watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
            },
          },
        },
      };
      if (hasCounterpartBadges) counterpartRow.badges = counterpartBadges;

      return {
        contents: {
          singleColumnMusicWatchNextResultsRenderer: {
            tabbedRenderer: {
              watchNextTabbedResultsRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      title: 'Up next',
                      selected: true,
                      content: {
                        musicQueueRenderer: {
                          content: {
                            playlistPanelRenderer: {
                              playlistId: 'RDAMVM_test',
                              contents: [
                                {
                                  playlistPanelVideoWrapperRenderer: {
                                    primaryRenderer: { playlistPanelVideoRenderer: primaryRow },
                                    counterpart: [
                                      { counterpartRenderer: { playlistPanelVideoRenderer: counterpartRow } },
                                    ],
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      };
    };

    const explicitBadge = [{ musicInlineBadgeRenderer: { icon: { iconType: 'MUSIC_EXPLICIT_BADGE' } } }];

    // 1) Explicit primary + counterpart with OMITTED badges field:
    // Real youtubei.js Parser turns omitted badges into observe([]), but raw presence check MUST keep it null!
    const rawOmittedCounterpart = buildRawNextPayload(explicitBadge, true, undefined, false, 'mv-real-1', 'song-real-omitted');
    const rawMap1 = extractRawPanelExplicitMap(rawOmittedCounterpart);
    expect(rawMap1.get('mv-real-1')).toBe(true);
    expect(rawMap1.get('song-real-omitted')).toBeNull();

    const execute1 = vi.fn(async () => ({ success: true, status_code: 200, data: rawOmittedCounterpart }));
    mocks.getMusicClient.mockResolvedValue({
      actions: { execute: execute1 },
      music: { getUpNext: vi.fn(), search: vi.fn().mockResolvedValue({ songs: null }) },
    });
    const matchedOmitted = await fetchAudioVersion('mv-real-1', true);
    expect(matchedOmitted?.videoId).toBe('song-real-omitted');
    expect(matchedOmitted?.explicit).toBeNull();

    // 2) Explicit primary + counterpart with explicit empty badges: [] (clean):
    // Raw presence check confirms false -> conflict with true -> MUST reject!
    const rawCleanCounterpart = buildRawNextPayload(explicitBadge, true, [], true, 'mv-real-2', 'song-real-clean');
    const rawMap2 = extractRawPanelExplicitMap(rawCleanCounterpart);
    expect(rawMap2.get('mv-real-2')).toBe(true);
    expect(rawMap2.get('song-real-clean')).toBe(false);

    const execute2 = vi.fn(async () => ({ success: true, status_code: 200, data: rawCleanCounterpart }));
    mocks.getMusicClient.mockResolvedValue({
      actions: { execute: execute2 },
      music: { getUpNext: vi.fn(), search: vi.fn().mockResolvedValue({ songs: null }) },
    });
    expect(await fetchAudioVersion('mv-real-2', true)).toBeNull();
  });

  it('preserves confirmed explicit flags per videoId from official lookup into search fallback in fetchAudioVersion (P1-3)', async () => {
    const getUpNext = vi.fn(async (_id: string, automix: boolean) => {
      if (automix) {
        return {
          contents: [
            {
              type: 'PlaylistPanelVideoWrapper',
              primary: {
                type: 'PlaylistPanelVideo',
                video_id: 'mv-clean-p13',
                title: { toString: () => 'Song P13' },
                artists: [{ name: 'Artist P13' }],
                duration: { seconds: 200 },
                badges: [],
              },
              counterpart: [
                {
                  type: 'PlaylistPanelVideo',
                  video_id: 'song-exp-p13',
                  title: { toString: () => 'Song P13' },
                  artists: [{ name: 'Artist P13' }],
                  album: { name: 'Album P13', id: 'MPREb_P13' },
                  duration: { seconds: 200 },
                  badges: [{ icon_type: 'MUSIC_EXPLICIT_BADGE' }],
                },
              ],
            },
          ],
        };
      }
      return {
        contents: [
          {
            type: 'PlaylistPanelVideo',
            video_id: 'mv-clean-p13',
            title: { toString: () => 'Song P13' },
            artists: [{ name: 'Artist P13' }],
            duration: { seconds: 200 },
            // Step 2 has no badges on seed -> must still carry forward source explicit=false from step 1!
          },
        ],
      };
    });

    const search = vi.fn(async () => ({
      songs: {
        contents: [
          // Rejected candidate B reappears WITHOUT badges (undefined -> explicit: null): MUST stay rejected!
          {
            type: 'MusicResponsiveListItem',
            id: 'song-exp-p13',
            item_type: 'song',
            title: 'Song P13',
            artists: [{ name: 'Artist P13' }],
            album: { name: 'Album P13', id: 'MPREb_P13' },
            duration: { seconds: 200 },
          },
          // Genuinely unknown candidate C (no badges, never confirmed conflicting): remains eligible!
          {
            type: 'MusicResponsiveListItem',
            id: 'song-unknown-p13',
            item_type: 'song',
            title: 'Song P13',
            artists: [{ name: 'Artist P13' }],
            album: { name: 'Album P13', id: 'MPREb_P13' },
            duration: { seconds: 200 },
          },
        ],
      },
    }));

    mocks.getMusicClient.mockResolvedValue({ music: { getUpNext, search } });
    const result = await fetchAudioVersion('mv-clean-p13', null);
    expect(result?.videoId).toBe('song-unknown-p13');
    expect(result?.explicit).toBeNull();
  });

  it('fetchHome loads signed-in shelves and continuations when MusicGridCarouselShelfView is present', async () => {
    const homeFixture = JSON.parse(
      readFileSync(resolve(__dirname, '../../../../fixtures/innertube/browse-home.json'), 'utf8'),
    );
    const firstPage = structuredClone(homeFixture);
    const carousel =
      firstPage.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0];
    firstPage.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents.unshift({
      musicGridCarouselShelfViewModel: {
        header: { sectionHeaderViewModel: { headline: { content: 'Speed dial' } } },
        contents: [{ unknownGridItemViewModel: { title: 'Ignored' } }],
      },
    });
    const secondPage = {
      continuationContents: {
        sectionListContinuation: {
          contents: [
            {
              musicGridCarouselShelfViewModel: {
                header: { sectionHeaderViewModel: { headline: { content: 'More' } } },
                contents: [{ unknownGridItemViewModel: { title: 'Ignored' } }],
              },
            },
            carousel,
          ],
        },
      },
    };

    const executeMock = vi
      .fn()
      .mockResolvedValueOnce(Parser.parseResponse(firstPage))
      .mockResolvedValueOnce(Parser.parseResponse(secondPage));
    mocks.getMusicClient.mockResolvedValue({ actions: { execute: executeMock } });

    const page1 = await fetchHome();
    expect(executeMock).toHaveBeenCalledWith('/browse', { browseId: 'FEmusic_home', client: 'YTMUSIC', parse: true });
    expect(page1.data.length).toBeGreaterThan(1);
    expect(page1.next).not.toBeNull();

    const page2 = await page1.next!();
    expect(executeMock).toHaveBeenNthCalledWith(2, '/browse', {
      continuation: expect.any(String),
      client: 'YTMUSIC',
      parse: true,
    });
    expect(page2.data.length).toBe(1);
    expect(page2.next).toBeNull();
  });

  it('stops fetchHome after 3 consecutive empty pages even when continuations keep arriving (P2-1)', async () => {
    const emptyFirst = (token: string) => ({
      contents: {
        is_node: true,
        item: () => ({ type: 'SectionList', contents: [], continuation: token }),
      },
    });
    const emptyNext = (token: string) => ({
      continuation_contents: { contents: [], continuation: token },
    });

    const executeMock = vi
      .fn()
      .mockResolvedValueOnce(emptyFirst('tok-1'))
      .mockResolvedValueOnce(emptyNext('tok-2'))
      .mockResolvedValueOnce(emptyNext('tok-3'));
    mocks.getMusicClient.mockResolvedValue({ actions: { execute: executeMock } });

    const p1 = await fetchHome();
    expect(p1.data).toEqual([]);
    expect(p1.next).not.toBeNull();

    const p2 = await p1.next!();
    expect(p2.data).toEqual([]);
    expect(p2.next).not.toBeNull();

    const p3 = await p2.next!();
    expect(p3.data).toEqual([]);
    expect(p3.next).toBeNull();
    expect(executeMock).toHaveBeenCalledTimes(3);
  });

  it('stops fetchHome immediately when a continuation token repeats (P2-1)', async () => {
    const executeMock = vi
      .fn()
      .mockResolvedValueOnce({
        contents: {
          is_node: true,
          item: () => ({ type: 'SectionList', contents: [], continuation: 'tok-repeat' }),
        },
      })
      .mockResolvedValueOnce({
        continuation_contents: { contents: [], continuation: 'tok-repeat' },
      });
    mocks.getMusicClient.mockResolvedValue({ actions: { execute: executeMock } });

    const p1 = await fetchHome();
    expect(p1.next).not.toBeNull();

    const p2 = await p1.next!();
    expect(p2.data).toEqual([]);
    expect(p2.next).toBeNull();
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it('keeps shelves and resets the empty streak when a later page within the limit has content (P2-1)', async () => {
    const homeFixture = JSON.parse(
      readFileSync(resolve(__dirname, '../../../../fixtures/innertube/browse-home.json'), 'utf8'),
    );
    const carousel =
      homeFixture.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0];
    const pageWithShelf = Parser.parseResponse({
      continuationContents: {
        sectionListContinuation: {
          contents: [carousel],
          continuations: [{ nextContinuationData: { continuation: 'tok-after-shelf' } }],
        },
      },
    } as never);

    const executeMock = vi
      .fn()
      .mockResolvedValueOnce({
        contents: {
          is_node: true,
          item: () => ({ type: 'SectionList', contents: [], continuation: 'tok-1' }),
        },
      })
      .mockResolvedValueOnce({
        continuation_contents: { contents: [], continuation: 'tok-2' },
      })
      .mockResolvedValueOnce(pageWithShelf);
    mocks.getMusicClient.mockResolvedValue({ actions: { execute: executeMock } });

    const p1 = await fetchHome();
    const p2 = await p1.next!();
    const p3 = await p2.next!();
    expect(p3.data.length).toBeGreaterThan(0);
    expect(p3.next).not.toBeNull();
  });
});

describe('fetchRadio WEB fallback and parseWebWatchQueue', () => {
  afterEach(() => {
    mocks.getInnertube.mockReset();
    mocks.getMusicClient.mockReset();
    vi.restoreAllMocks();
  });

  const musicSeedOnly = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../fixtures/innertube/next-music-seed-only.json'), 'utf8'),
  );
  const webRadioTrimmed = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../fixtures/innertube/next-web-radio-trimmed.json'), 'utf8'),
  );

  it('parses simpleText rows, strips " - Topic", keeps unknown kind as null, and drops live/unplayable rows', () => {
    const withNoise = {
      contents: {
        twoColumnWatchNextResults: {
          playlist: {
            playlist: {
              contents: [
                ...webRadioTrimmed.contents.twoColumnWatchNextResults.playlist.playlist.contents,
                {
                  playlistPanelVideoRenderer: {
                    videoId: 'live1',
                    title: { simpleText: '24/7 Live Radio' },
                    longBylineText: { runs: [{ text: 'Lofi' }] },
                    thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: 'LIVE' } }],
                  },
                },
                {
                  playlistPanelVideoRenderer: {
                    videoId: 'dead1',
                    title: { simpleText: 'Unavailable' },
                    longBylineText: { runs: [{ text: 'Nobody' }] },
                    unplayableText: { simpleText: 'Video unavailable' },
                  },
                },
              ],
            },
          },
        },
      },
    };

    const parsed = parseWebWatchQueue(withNoise);
    expect(parsed.map((c) => c.track.videoId)).toEqual([
      'dEfl-ObuapA',
      'WFRB9zl8tS8',
      'rSyJ8U-e4v8',
      'ulfY8WQE_HE',
      'kagoEGKHZvU',
      'dy90tA3TT1c',
    ]);

    const seed = parsed[0]!;
    expect(seed.track.title).toBe('Dramaturgy');
    expect(seed.track.artists).toEqual([{ name: 'Eve', id: null }]);
    expect(seed.track.durationSec).toBe(239);
    expect(seed.track.album).toBeNull();
    expect(seed.track.explicit).toBeNull();
    // Unknown kind is null — never falsely labelled as an official audio track (false).
    expect(seed.isVideo).toBeNull();

    const topic = parsed.find((c) => c.track.videoId === 'rSyJ8U-e4v8')!;
    expect(topic.track.artists).toEqual([{ name: 'Walkure', id: null }]);
    expect(topic.isVideo).toBeNull();

    expect(parsed.filter((c) => c.isVideo === true).map((c) => c.track.videoId)).toEqual([
      'ulfY8WQE_HE',
      'kagoEGKHZvU',
      'dy90tA3TT1c',
    ]);
  });

  it('falls back to anonymous WEB next once when YTMUSIC returns only the seed', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ data: musicSeedOnly })
      .mockResolvedValueOnce({ data: webRadioTrimmed });
    mocks.getMusicClient.mockResolvedValue({ session: { logged_in: false }, actions: { execute } });

    const radio = await fetchRadio('gPdua5JqBgw');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenNthCalledWith(2, '/next', {
      videoId: 'gPdua5JqBgw',
      playlistId: 'RDAMVMgPdua5JqBgw',
      client: 'WEB',
      parse: false,
    });
    expect(radio.seedIsVideo).toBe(false);
    expect(radio.candidates.length).toBe(6);
  });

  it('uses the anonymous Innertube client for the WEB fallback even when the user is signed in', async () => {
    const signedExecute = vi.fn().mockResolvedValueOnce({ data: musicSeedOnly });
    const anonExecute = vi.fn().mockResolvedValueOnce({ data: webRadioTrimmed });
    mocks.getMusicClient.mockResolvedValue({ session: { logged_in: true }, actions: { execute: signedExecute } });
    mocks.getInnertube.mockResolvedValue({ session: { logged_in: false }, actions: { execute: anonExecute } });

    const radio = await fetchRadio('gPdua5JqBgw');
    expect(signedExecute).toHaveBeenCalledTimes(1);
    expect(mocks.getInnertube).toHaveBeenCalledTimes(1);
    expect(anonExecute).toHaveBeenCalledTimes(1);
    expect(radio.candidates.length).toBe(6);
  });

  it('does not call WEB fallback when YTMUSIC already returned related tracks', async () => {
    const fullRadio = JSON.parse(
      readFileSync(resolve(__dirname, '../../../../fixtures/innertube/next-radio.json'), 'utf8'),
    );
    const execute = vi.fn().mockResolvedValueOnce({ data: fullRadio });
    mocks.getMusicClient.mockResolvedValue({ session: { logged_in: false }, actions: { execute } });

    const radio = await fetchRadio('QQnc-hM80UQ');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(radio.candidates.length).toBeGreaterThan(1);
  });

  it('returns the original seed-only result when WEB fallback succeeds with no non-seed tracks', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ data: musicSeedOnly })
      .mockResolvedValueOnce({ data: { contents: {} } });
    mocks.getMusicClient.mockResolvedValue({ session: { logged_in: false }, actions: { execute } });

    const radio = await fetchRadio('gPdua5JqBgw');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(radio.candidates.map((c) => c.track.videoId)).toEqual(['gPdua5JqBgw']);
  });

  it('rejects when WEB fallback fails so AutoPlay backs off instead of cooling down', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ data: musicSeedOnly })
      .mockRejectedValueOnce(new Error('HTTP 403 Forbidden'));
    mocks.getMusicClient.mockResolvedValue({ session: { logged_in: false }, actions: { execute } });

    await expect(fetchRadio('gPdua5JqBgw')).rejects.toThrow('HTTP 403 Forbidden');
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
