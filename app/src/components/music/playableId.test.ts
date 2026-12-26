// @vitest-environment happy-dom
// GRIFFIN: albums, podcasts and channels reached the player as if their ids were videos'.
import { beforeEach, expect, it, vi } from 'vitest';
import type { MusicItem } from '@/data/music/types';
import { usePlayer } from '@/state/player';
import { hrefFor, playableId } from './links';
import { playTrack, toTrack } from './play';

const item = (id: string, kind: MusicItem['kind'] = 'unknown') => ({ kind, id, title: 'x', subtitle: '', artists: [], album: null, thumbnail: null, wide: false, durationSec: null, explicit: null }) as MusicItem;
const play = vi.fn();
beforeEach(() => {
  play.mockClear();
  usePlayer.setState({ playTrack: play });
});

it.each([
  ['dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ['PLabcdefghi', 'PLabcdefghi'],
  ['UCabcdefghi', 'UCabcdefghi'],
  ['MPEDdQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ['src:addon:1', 'src:addon:1'],
  ['disk:song.flac', 'disk:song.flac'],
  ['MPREb_abcdefghijk', null],
  ['MPSPPLabcdefghijklmno', null],
  ['MPADUCabcdefghijklmnopqrstuv', null],
  ['MPADabcdefg', 'MPADabcdefg'],
  ['VLPLabcdefghijklmno', null],
  ['UCabcdefghijklmnopqrstuv', null],
  ['', null],
])('%s plays as %s', (id, plays) => {
  expect(playableId(id)).toBe(plays);
  playTrack(item(id));
  playTrack(toTrack(item(id)));
  expect(play.mock.calls.map(([track]) => track.videoId)).toEqual(plays ? [plays, plays] : []);
});

it('opens a page’s id where the item says no kind of its own, and leaves songs to play', () => {
  expect(hrefFor(item('MPREb_abcdefghijk'))).toBe('/album/MPREb_abcdefghijk');
  expect(hrefFor(item('MPREb_abcdefghijk', 'song'))).toBe('/album/MPREb_abcdefghijk');
  expect(hrefFor(item('MPSPPLabcdefghijklmno', 'episode'))).toBe('/browse/MPSPPLabcdefghijklmno');
  expect(hrefFor(item('MPADUCabcdefghijklmnopqrstuv'))).toBe('/browse/MPADUCabcdefghijklmnopqrstuv');
  expect(hrefFor(item('MPEDdQw4w9WgXcQ', 'episode'))).toBeNull();
  expect(hrefFor(item('dQw4w9WgXcQ', 'song'))).toBeNull();
});
