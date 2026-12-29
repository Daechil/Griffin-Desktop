import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let musicDir = '';

vi.mock('electron', () => ({
  app: {
    getPath: () => musicDir,
  },
}));

const { playbackFlush, playbackGet, playbackSaveNow, playbackSet } = await import('./playbackStore');

beforeEach(() => {
  musicDir = mkdtempSync(join(tmpdir(), 'bitchord-playback-'));
});

afterEach(() => {
  rmSync(musicDir, { recursive: true, force: true });
});

describe('playbackStore', () => {
  it('saves and flushes the last played track and timespan to config/playback.json', () => {
    playbackSet({
      accountId: 'anonymous',
      track: {
        videoId: 'dQw4w9WgXcQ',
        title: 'Never Gonna Give You Up',
        artists: [{ name: 'Rick Astley', id: 'UC123' }],
        album: { name: 'Whenever You Need Somebody', id: 'MPREb_1' },
        durationSec: 213,
        explicit: false,
        thumbnail: 'https://example.com/art.jpg',
        index: 1,
        plays: null,
      },
      positionSec: 74.5,
      durationSec: 213,
      source: { title: 'Test Album', type: 'album', id: 'MPREb_1' },
      lastYtVideoId: 'prevYt12345',
      savedAt: 1700000000000,
    });

    playbackFlush();

    const file = join(musicDir, 'Griffin', 'config', 'playback.json');
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    expect(disk.track.videoId).toBe('dQw4w9WgXcQ');
    expect(disk.positionSec).toBe(74.5);
    expect(disk.lastYtVideoId).toBe('prevYt12345');
    expect(playbackGet()?.track.title).toBe('Never Gonna Give You Up');
    expect(playbackGet()?.lastYtVideoId).toBe('prevYt12345');
  });

  it('keeps what a Music Only song is matched as and its row ids, drops a broken one, and reads files without', () => {
    const track = { videoId: 'cut', title: 'Song (MV)', artists: [], album: null, durationSec: 200, explicit: false, thumbnail: null, index: null, plays: null };
    const matchAs = { title: 'Song', artists: [{ name: 'Artist', id: null }], album: { name: 'Album', id: 'MPREb_1' } };
    const save = (extra: object) => playbackSet({ accountId: null, track: { ...track, ...extra }, aliasVideoIds: ['mv-row', 7], positionSec: 1, durationSec: 200, source: null, savedAt: 1 });

    expect(save({ matchAs })).toMatchObject({ track: { title: 'Song (MV)', matchAs }, aliasVideoIds: ['mv-row'] });
    playbackFlush();
    expect(JSON.parse(readFileSync(join(musicDir, 'Griffin', 'config', 'playback.json'), 'utf8')).track.matchAs).toEqual(matchAs);

    for (const broken of ['Song', { title: 3, artists: matchAs.artists }, { title: 'Song', artists: 'Artist' }, null]) {
      expect(save({ matchAs: broken })?.track).toEqual(track);
    }
    expect(save({})?.track).toEqual(track);
  });

  it('keeps that the song is a music video, and nothing else said there', () => {
    const track = { videoId: 'mv', title: 'Song (MV)', artists: [], album: null, durationSec: 200, explicit: false, thumbnail: null, index: null, plays: null };
    const save = (video: unknown) => playbackSet({ accountId: null, track: { ...track, video }, positionSec: 1, durationSec: 200, source: null, savedAt: 1 });
    expect(save(true)?.track).toEqual({ ...track, video: true });
    for (const other of [false, 'yes', undefined]) expect(save(other)?.track).toEqual(track);
  });

  it('reads a file from before, and drops blank names and ids from a damaged one', async () => {
    const dir = join(musicDir, 'Griffin', 'config');
    mkdirSync(dir, { recursive: true });
    const read = async (raw: string) => {
      writeFileSync(join(dir, 'playback.json'), raw);
      vi.resetModules();
      return (await import('./playbackStore')).playbackGet();
    };
    const track = { videoId: 'cut', title: 'Song', artists: [{ name: 'Artist', id: 'UC1' }], album: null, durationSec: 200 };
    const old = await read(JSON.stringify({ accountId: null, track, positionSec: 5, durationSec: 200, source: null, savedAt: 1 }));
    expect(old).toMatchObject({ track, positionSec: 5 });
    expect(old).not.toHaveProperty('aliasVideoIds');
    expect(old!.track).not.toHaveProperty('matchAs');

    const damaged = await read(
      JSON.stringify({
        track: { ...track, artists: [{ name: ' ', id: 'UC1' }, { name: ' Artist ', id: ' ' }], matchAs: { title: 'Song', artists: [{ name: '  ' }] } },
        aliasVideoIds: [' ', 'mv-row', 3],
      }),
    );
    expect(damaged).toMatchObject({ track: { artists: [{ name: 'Artist', id: null }] }, aliasVideoIds: ['mv-row'] });
    expect(damaged!.track).not.toHaveProperty('matchAs');
    expect(await read('{"track":{"videoId":"cu')).toBeNull();
  });

  it('writes immediately on playbackSaveNow and ignores invalid payloads', () => {
    playbackSet({ invalid: true });
    playbackFlush();

    playbackSaveNow({
      accountId: '0:own',
      track: {
        videoId: 'abc12345678',
        title: 'Saved Now',
        artists: [],
        album: null,
        durationSec: 180,
        explicit: false,
        thumbnail: null,
        index: null,
        plays: null,
      },
      positionSec: 42,
      durationSec: 180,
      source: null,
      savedAt: 1700000001000,
    });

    const file = join(musicDir, 'Griffin', 'config', 'playback.json');
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    expect(disk.accountId).toBe('0:own');
    expect(disk.positionSec).toBe(42);
  });

  it('falls back to userData/config/playback.json when Music/Griffin/config cannot be created', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(musicDir, 'Griffin'), { recursive: true });
    writeFileSync(join(musicDir, 'Griffin', 'config'), 'blocked');

    vi.resetModules();
    const fresh = await import('./playbackStore');
    fresh.playbackSaveNow({
      accountId: '0:own',
      track: {
        videoId: 'xyz12345678',
        title: 'Fallback Track',
        artists: [],
        album: null,
        durationSec: 120,
        explicit: false,
        thumbnail: null,
        index: null,
        plays: null,
      },
      positionSec: 10,
      durationSec: 120,
      source: null,
      savedAt: 1700000002000,
    });

    const fallbackFile = join(musicDir, 'config', 'playback.json');
    const disk = JSON.parse(readFileSync(fallbackFile, 'utf8'));
    expect(disk.track.videoId).toBe('xyz12345678');
    expect(fresh.playbackGet()?.track.title).toBe('Fallback Track');
  });
});
