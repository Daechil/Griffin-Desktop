import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Parser, YTMusic } from 'youtubei.js';
import {
  firstBrowseArtwork,
  mapAlbum,
  mapArtist,
  mapCategories,
  mapHome,
  mapHomeResponse,
  mapPlaylist,
  mapSearch,
  mapShelves,
  mapSuggestions,
} from './mappers';
import type { BrowsePage } from './types';

// Real responses captured by scripts/capture-fixtures.mjs (prompt §0:
// parsers are tested against what YouTube actually sends). YouTube.js parses
// them exactly as it would a live response.

const fixture = (name: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../fixtures/innertube/${name}.json`, import.meta.url)), 'utf8'));
const response = (name: string) => ({ success: true, status_code: 200, data: fixture(name) }) as never;
const actions = { session: { context: { client: {} } } } as never;

describe('home', () => {
  it('maps every carousel into a titled shelf with items', () => {
    const shelves = mapHome(new YTMusic.HomeFeed(response('browse-home'), actions));
    expect(shelves.length).toBeGreaterThan(1);
    for (const shelf of shelves) {
      expect(shelf.title).not.toBe('');
      expect(shelf.items.length).toBeGreaterThan(0);
      for (const item of shelf.items) {
        expect(item.id).not.toBe('');
        expect(item.title).not.toBe('');
        expect(item.thumbnail).toMatch(/^https:/);
      }
    }
    // This capture (signed out) holds playlist and album carousels only.
    expect(shelves.every((s) => s.layout === 'square' || s.layout === 'video')).toBe(true);
  });

  it('maps MusicGridCarouselShelfView and isolates unknown or throwing shelves without breaking the home page', () => {
    const raw = fixture('browse-home');
    const expected = mapHome(new YTMusic.HomeFeed(response('browse-home'), actions));

    const tabContents = raw.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents;
    const firstCarousel = tabContents[0];
    const firstTwoRow = firstCarousel.musicCarouselShelfRenderer.contents[0];

    // 1) Unknown shelf with non-standard items is skipped without crashing the feed.
    const withUnknown = structuredClone(raw);
    withUnknown.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents.unshift({
      musicGridCarouselShelfViewModel: {
        header: { sectionHeaderViewModel: { headline: { content: 'Speed dial' } } },
        contents: [{ unknownGridItemViewModel: { title: 'Ignored' } }],
      },
    });
    const parsedUnknown = mapHomeResponse(Parser.parseResponse(withUnknown));
    expect(parsedUnknown.shelves).toEqual(expected);
    expect(parsedUnknown.continuation).toBeTruthy();

    // 2) MusicGridCarouselShelfView carrying known MusicTwoRowItems with basic header or headline header is mapped.
    const withGridBasic = structuredClone(raw);
    withGridBasic.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents.unshift({
      musicGridCarouselShelfViewModel: {
        header: {
          musicCarouselShelfBasicHeaderRenderer: {
            title: { runs: [{ text: 'Made for you' }] },
            strapline: { runs: [{ text: 'Picked for you' }] },
          },
        },
        contents: [firstTwoRow],
      },
    });
    const parsedBasic = mapHomeResponse(Parser.parseResponse(withGridBasic));
    expect(parsedBasic.shelves[0]?.title).toBe('Made for you');
    expect(parsedBasic.shelves[0]?.strapline).toBe('Picked for you');
    expect(parsedBasic.shelves[0]?.items[0]?.title).not.toBe('');
    expect(parsedBasic.shelves.slice(1)).toEqual(expected);

    const withGridHeadline = structuredClone(raw);
    withGridHeadline.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents.unshift({
      musicGridCarouselShelfViewModel: {
        header: { sectionHeaderViewModel: { headline: { content: 'Speed dial' } } },
        contents: [firstTwoRow],
      },
    });
    const parsedHeadline = mapHomeResponse(Parser.parseResponse(withGridHeadline));
    expect(parsedHeadline.shelves[0]?.title).toBe('Speed dial');
    expect(parsedHeadline.shelves.slice(1)).toEqual(expected);

    // 3) Continuation with unknown shelf + known carousel preserves remaining shelves and next token.
    const contRaw = {
      continuationContents: {
        sectionListContinuation: {
          contents: [
            {
              musicGridCarouselShelfViewModel: {
                header: { sectionHeaderViewModel: { headline: { content: 'Speed dial' } } },
                contents: [{ unknownGridItemViewModel: { title: 'Ignored' } }],
              },
            },
            firstCarousel,
          ],
          continuations: [{ nextContinuationData: { continuation: 'next-token-123' } }],
        },
      },
    };
    const parsedCont = mapHomeResponse(Parser.parseResponse(contRaw));
    expect(parsedCont.shelves).toEqual([expected[0]]);
    expect(parsedCont.continuation).toBe('next-token-123');

    // 4) A single throwing malformed shelf must never break the rest of the home shelves.
    const throwingShelf = {
      get type() {
        throw new TypeError('unexpected shelf getter error');
      },
    };
    const parsed = Parser.parseResponse(raw) as unknown as {
      contents: { item: () => { tabs: { content: { contents: unknown[] } }[] } };
    };
    const mixed = [throwingShelf, ...parsed.contents.item().tabs[0]!.content.contents];
    expect(mapShelves(mixed)).toEqual(expected);
  });
});

describe('explore', () => {
  it('lays out a list of songs as a tracks shelf', () => {
    const explore = new YTMusic.Explore(response('browse-explore'));
    const trending = mapShelves(explore.sections).find((s) => s.items[0]?.kind === 'video' && s.layout === 'tracks');
    expect(trending?.items.length).toBeGreaterThan(0);
  });

  it('maps new releases as albums and new videos as wide', () => {
    const explore = new YTMusic.Explore(response('browse-explore'));
    const shelves = mapShelves(explore.sections);
    const albums = shelves.find((s) => s.items[0]?.kind === 'album');
    expect(albums?.layout).toBe('square');
    expect(albums?.seeAll?.browseId).toMatch(/^FEmusic_/);
    expect(shelves.some((s) => s.layout === 'video')).toBe(true);
  });
});

describe('album', () => {
  const album = mapAlbum('MPREb_test', new YTMusic.Album(response('browse-album')));

  it('reads the header', () => {
    expect(album.title).not.toBe('');
    expect(album.subtitle).toMatch(/•/);
    expect(album.meta).toMatch(/songs?|minutes?/i);
    expect(album.thumbnail).toMatch(/^https:/);
    expect(album.artists.length).toBeGreaterThan(0);
    expect(album.artists[0]!.id).toMatch(/^UC/);
    expect(album.playlistId).toMatch(/^OLAK/);
    expect(album.description).toContain('https://en.wikipedia.org/wiki/OK_Computer');
    expect(album.description).not.toContain('OK_Comp...');
  });

  it('reads numbered tracks with durations', () => {
    expect(album.tracks.length).toBeGreaterThan(3);
    album.tracks.forEach((track, i) => {
      expect(track.videoId).toMatch(/^[\w-]{11}$/);
      expect(track.title).not.toBe('');
      expect(track.index).toBe(i + 1);
      expect(track.durationSec).toBeGreaterThan(0);
    });
  });
});

describe('playlist', () => {
  it('reads the header and tracks with artists and artwork', () => {
    const page = new YTMusic.Playlist(response('browse-playlist'), actions);
    const playlist = mapPlaylist('VLtest', page);
    expect(playlist.title).not.toBe('');
    expect(playlist.thumbnail).toMatch(/^https:/);
    expect(playlist.tracks.length).toBeGreaterThan(3);
    const track = playlist.tracks[0]!;
    expect(track.artists.length).toBeGreaterThan(0);
    expect(track.thumbnail).toMatch(/^https:/);
    expect(track.durationSec).toBeGreaterThan(0);
  });
});

describe('artist', () => {
  it('reads the hero, top songs and shelves', () => {
    const artist = mapArtist('UCtest', new YTMusic.Artist(response('browse-artist'), actions));
    expect(artist.name).not.toBe('');
    expect(artist.heroImage).toMatch(/^https:/);
    expect(artist.topSongs.length).toBeGreaterThan(0);
    expect(artist.shelves.some((s) => s.items[0]?.kind === 'album')).toBe(true);
    expect(artist.shelves.some((s) => s.layout === 'circle')).toBe(true);
    expect(artist.description).toContain('https://en.wikipedia.org/wiki/Radiohead');
    expect(artist.description).toContain('http://creativecommons.org/licenses/by-sa/3.0/legalcode');
  });
});

describe('search', () => {
  it('groups results by kind behind a top result', () => {
    const results = mapSearch(new YTMusic.Search(response('search-all'), actions, { is_filtered: false } as never));
    expect(results.top.length).toBeGreaterThan(1);
    expect(results.top[0]!.title).not.toBe('');
    expect(results.songs.length).toBeGreaterThan(0);
    expect(results.albums.length + results.playlists.length).toBeGreaterThan(0);
    const ids = [...results.songs, ...results.albums, ...results.artists, ...results.playlists, ...results.videos].map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// GRIFFIN: a song played from the top card needs its artist, or the lossless lookup is skipped.
describe('search top card credits', () => {
  type RawRun = { text: string; navigationEndpoint?: unknown };
  const link = (text: string, browseId: string, pageType: string): RawRun => ({
    text,
    navigationEndpoint: {
      browseEndpoint: { browseId, browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType } } },
    },
  });
  const artist = (name: string, id: string) => link(name, id, 'MUSIC_PAGE_TYPE_ARTIST');
  const album = (name: string) => link(name, 'MPREb_album', 'MUSIC_PAGE_TYPE_ALBUM');
  const dot: RawRun = { text: ' • ' };
  const plain = (text: string): RawRun => ({ text });
  const watch = { watchEndpoint: { videoId: 'vid00000001' } };

  /** The captured search page with its card's title, subtitle and link replaced. */
  const search = (title: string, runs: RawRun[], onTap: unknown = watch) => {
    const raw = fixture('search-all');
    const sections = raw.contents.tabbedSearchResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents;
    const card = sections.find((s: Record<string, unknown>) => s.musicCardShelfRenderer).musicCardShelfRenderer;
    Object.assign(card, { title: { runs: [{ text: title }] }, subtitle: { runs }, onTap });
    return mapSearch(new YTMusic.Search({ success: true, status_code: 200, data: raw } as never, actions, { is_filtered: false } as never));
  };
  const top = (title: string, runs: RawRun[], onTap?: unknown) => search(title, runs, onTap).top[0]!;

  it.each([
    ['Korean', '노래', '조회수 123만회'],
    ['Korean plays', '노래', '1.2억회 재생'],
    ['English', 'Song', '1.2M plays'],
  ])('credits a %s song card to its linked artist only', (_, type, tally) => {
    const item = top('사라지네 (Vocal. 이스마엘)', [
      plain(type), dot, artist('ProjectMoon', 'UCpm'), dot, album('Limbus Company'), dot, plain(tally), dot, plain('3:27'),
    ]);
    expect(item).toMatchObject({ kind: 'song', id: 'vid00000001', title: '사라지네 (Vocal. 이스마엘)' });
    expect(item.artists).toEqual([{ name: 'ProjectMoon', id: 'UCpm' }]);
  });

  it.each([' & ', ' 및 ', ', '])('credits every artist joined by "%s"', (joiner) => {
    const item = top('APT.', [plain('Song'), dot, artist('ROSÉ', 'UCrose'), plain(joiner), artist('Bruno Mars', 'UCbm'), dot, plain('2:50')]);
    expect(item.artists).toEqual([{ name: 'ROSÉ', id: 'UCrose' }, { name: 'Bruno Mars', id: 'UCbm' }]);
  });

  it('keeps an unlinked artist credited next to a linked one', () => {
    const item = top('Duet', [plain('노래'), dot, artist('ProjectMoon', 'UCpm'), plain(' 및 이스마엘'), dot, plain('3:27')]);
    expect(item.artists).toEqual([{ name: 'ProjectMoon', id: 'UCpm' }, { name: '이스마엘', id: null }]);
  });

  it.each([
    ['separate runs', [plain('노래'), dot, plain('ProjectMoon'), dot, plain('3:27')]],
    ['one run', [plain('Song • ProjectMoon • 1.2M plays • 3:27')]],
    ['a tally before the name', [plain('동영상'), dot, plain('조회수 12만회'), dot, plain('ProjectMoon'), dot, plain('1:03:27')]],
  ])('reads an artist without a link from %s', (_, runs) => {
    expect(top('사라지네', runs).artists).toEqual([{ name: 'ProjectMoon', id: null }]);
  });

  it('keeps an unlinked name containing "&" whole', () => {
    const item = top('The Boxer', [plain('Song'), dot, plain('Simon & Garfunkel'), dot, plain('5:09')]);
    expect(item.artists).toEqual([{ name: 'Simon & Garfunkel', id: null }]);
  });

  it.each([
    ['노래', '조회수 1.2억회', '3:27'],
    ['Song', '1,234 views', '1:03:27'],
    ['동영상', '조회수 없음', '0:27'],
    ['Video', 'No views', '3:27'],
  ])('never takes "%s", "%s" or "%s" for an artist', (type, tally, length) => {
    expect(top('Untitled', [plain(type), dot, album('Album'), dot, plain(tally), dot, plain(length)]).artists).toEqual([]);
  });

  it.each([['Video', '1.2B views'], ['동영상', '조회수 12억회']])('files a "%s" card under videos with its channel', (type, tally) => {
    const results = search('Gangnam Style', [
      plain(type), dot, link('officialpsy', 'UCpsy', 'MUSIC_PAGE_TYPE_USER_CHANNEL'), dot, plain(tally), dot, plain('4:13'),
    ]);
    expect(results.top[0]).toMatchObject({ kind: 'video', artists: [{ name: 'officialpsy', id: 'UCpsy' }] });
    expect(results.videos.map((v) => v.id)).toContain('vid00000001');
    expect(results.songs.map((v) => v.id)).not.toContain('vid00000001');
  });

  it.each([
    ['artist', 'UCiu', [plain('아티스트'), dot, plain('월간 시청자 2540만명')]],
    ['album', 'MPREb_x', [plain('앨범'), dot, artist('Radiohead', 'UCrh'), dot, plain('1997년')]],
    ['album', 'MPREb_x', [plain('Single'), dot, artist('Lady Gaga', 'UClg'), plain(' & '), artist('Bruno Mars', 'UCbm'), dot, plain('2024')]],
    ['playlist', 'VLPLx', [plain('재생목록'), dot, link('Dave', 'UCd', 'MUSIC_PAGE_TYPE_USER_CHANNEL')]],
  ])('leaves an %s card (%s) as it was', (kind, browseId, runs) => {
    const item = top('Card', runs, { browseEndpoint: { browseId } });
    expect(item).toMatchObject({ kind, id: browseId, title: 'Card', artists: [], subtitle: runs.map((r) => r.text).join('') });
  });
});

describe('suggestions', () => {
  it('splits completions into typed and remaining parts', async () => {
    // As YouTube.js's getSearchSuggestions reads them.
    const { Parser, YTNodes } = await import('youtubei.js');
    const parsed = Parser.parseResponse(fixture('search-suggestions'));
    const suggestions = mapSuggestions(parsed.contents_memo!.getType(YTNodes.SearchSuggestionsSection));
    expect(suggestions.queries.length).toBeGreaterThan(0);
    expect(suggestions.queries[0]!.typed + suggestions.queries[0]!.rest).toBe(suggestions.queries[0]!.text);
  });
});

describe('categories', () => {
  it('reads tile titles, colours and links from the raw moods page', () => {
    const groups = mapCategories(fixture('browse-moods-and-genres'));
    expect(groups.map((g) => g.title)).toEqual(expect.arrayContaining(['Genres']));
    const tile = groups[0]!.categories[0]!;
    expect(tile.title).not.toBe('');
    expect(tile.color).toMatch(/^rgb\(/);
    expect(tile.link.browseId).toBe('FEmusic_moods_and_genres_category');
  });

  it('borrows the tile cover from the first artwork on the page the tile opens', () => {
    const page = {
      title: 'Chill',
      shelves: [
        {
          title: 'Playlists',
          strapline: null,
          layout: 'square',
          items: [
            { thumbnail: null, wide: false },
            { thumbnail: 'https://img/shelf-cover.jpg', wide: false },
          ],
          seeAll: null,
        },
      ],
      grid: [{ thumbnail: 'https://img/grid-cover.jpg', wide: true }],
      tracks: [{ thumbnail: 'https://img/track-cover.jpg' }],
    } as unknown as BrowsePage;
    expect(firstBrowseArtwork(page)).toEqual({ thumbnail: 'https://img/shelf-cover.jpg', wide: false });
    expect(firstBrowseArtwork({ ...page, shelves: [] })).toEqual({ thumbnail: 'https://img/grid-cover.jpg', wide: true });
    expect(firstBrowseArtwork({ ...page, shelves: [], grid: [] })).toEqual({ thumbnail: 'https://img/track-cover.jpg', wide: false });
    expect(firstBrowseArtwork({ title: '', shelves: [], grid: [], tracks: [] })).toBeNull();
  });
});
