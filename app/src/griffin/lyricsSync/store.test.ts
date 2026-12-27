// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { songOffset, type AutoSync, type SongSyncRecord } from './offsets';

/** A database that outlives the module, so importing the store again is a restart. */
const { disk, mockConfigSet } = vi.hoisted(() => ({
  disk: {
    rows: new Map<string, unknown>(),
    names: [] as string[],
    openFails: false,
    readFails: false,
    writeFails: false,
    /** Set to hold the first read until the test lets it go. */
    gate: null as Promise<void> | null,
  },
  mockConfigSet: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('idb', () => ({
  openDB: async (name: string) => {
    disk.names.push(name);
    if (disk.openFails) throw new Error('open failed');
    return {
      getAll: async () => {
        await disk.gate;
        if (disk.readFails) throw new Error('read failed');
        return structuredClone([...disk.rows.values()]);
      },
      put: async (_store: string, value: unknown, key: string) => {
        if (disk.writeFails) throw new Error('write failed');
        disk.rows.set(key, structuredClone(value));
      },
      delete: async (_store: string, key: string) => {
        if (disk.writeFails) throw new Error('write failed');
        disk.rows.delete(key);
      },
    };
  },
}));

vi.mock('@/desktop', () => ({
  desktop: { config: { get: async () => ({ lyrics: { offsetMs: 700 } }), set: mockConfigSet } },
}));

/** The app started afresh over the same disk. */
async function start() {
  vi.resetModules();
  return import('./store');
}

const now = { audioKey: null, lyricsId: 'L1' };
const row = (trackKey: string, setAt: number, extra: Partial<SongSyncRecord> = {}): SongSyncRecord => ({
  v: 1,
  trackKey,
  manual: { ms: 500, baseMs: 0, epoch: 0, lyricsId: 'L1', setAt },
  ...extra,
});

beforeEach(() => {
  localStorage.clear();
  disk.rows.clear();
  disk.names.length = 0;
  Object.assign(disk, { openFails: false, readFails: false, writeFails: false, gate: null });
  mockConfigSet.mockClear();
});

describe('per-song sync store', () => {
  it('reads back at once, and after a restart', async () => {
    const first = await start();
    await first.syncStoreReady;
    first.setManualOffset('song-a', 1_000, now);
    expect(first.songRecord('song-a')?.manual).toMatchObject({ ms: 1_000, baseMs: 0, lyricsId: 'L1' });
    expect(first.songRecord('song-b')).toBeUndefined();
    await first.syncStoreSaved();

    const second = await start();
    await second.syncStoreReady;
    expect(second.songRecord('song-a')?.manual).toMatchObject({ ms: 1_000, baseMs: 0, lyricsId: 'L1' });
    expect(disk.names).toEqual(['griffin-lyrics-sync', 'griffin-lyrics-sync']);
  });

  it('keeps a manual 0, and removes the record when the manual value is cleared', async () => {
    const store = await start();
    await store.syncStoreReady;
    store.setManualOffset('song-a', 0, now);
    await store.syncStoreSaved();
    expect((disk.rows.get('song-a') as SongSyncRecord).manual?.ms).toBe(0);

    store.clearManualOffset('song-a');
    expect(store.songRecord('song-a')).toBeUndefined();
    await store.syncStoreSaved();
    expect(disk.rows.has('song-a')).toBe(false);
  });

  it('clears only the manual value of a record that holds more', async () => {
    const deltas = [{ toAudio: 'addon:x:1', ms: 1_500, confidence: 1, algo: 1, at: 5, verified: false }];
    disk.rows.set('song-a', row('song-a', 10, { deltas }));
    const store = await start();
    await store.syncStoreReady;
    store.clearManualOffset('song-a');
    await store.syncStoreSaved();
    expect(disk.rows.get('song-a')).toEqual({ v: 1, trackKey: 'song-a', deltas });
  });

  it('applies what was set before the disk answered on top of what it held', async () => {
    const deltas = [{ toAudio: 'addon:x:1', ms: 1_500, confidence: 1, algo: 1, at: 5, verified: false }];
    disk.rows.set('song-a', row('song-a', 10, { deltas }));
    disk.rows.set('song-b', row('song-b', 10));
    let open!: () => void;
    disk.gate = new Promise<void>((resolve) => (open = resolve));
    const store = await start();
    store.setManualOffset('song-a', 2_000, now);
    store.clearManualOffset('song-b');
    expect(store.songRecord('song-a')?.manual?.ms).toBe(2_000);
    // Nothing is written over a record that has not been read yet.
    await new Promise((resolve) => setTimeout(resolve));
    expect(disk.rows.get('song-a')).toMatchObject({ manual: { ms: 500 }, deltas });
    open();
    await store.syncStoreReady;
    await store.syncStoreSaved();
    expect(store.songRecord('song-a')).toMatchObject({ manual: { ms: 2_000 }, deltas });
    expect(store.songRecord('song-b')).toBeUndefined();
    expect(disk.rows.get('song-a')).toMatchObject({ manual: { ms: 2_000 }, deltas });
    expect(disk.rows.has('song-b')).toBe(false);
  });

  it('keeps 5,000 songs and drops the oldest first', async () => {
    for (let i = 0; i < 5_002; i++) disk.rows.set(`s${i}`, row(`s${i}`, i));
    const store = await start();
    await store.syncStoreReady;
    await store.syncStoreSaved();
    expect(disk.rows.size).toBe(5_000);
    expect(store.songRecord('s0')).toBeUndefined();
    expect(store.songRecord('s1')).toBeUndefined();
    expect(store.songRecord('s2')).toBeDefined();

    store.setManualOffset('newest', 300, now);
    await store.syncStoreSaved();
    expect(disk.rows.size).toBe(5_000);
    expect(store.songRecord('s2')).toBeUndefined();
    expect(disk.rows.has('s2')).toBe(false);
    expect(store.songRecord('newest')?.manual?.ms).toBe(300);
  });

  it.each(['openFails', 'readFails'] as const)('works from an empty store when the disk cannot be read (%s)', async (failure) => {
    disk.rows.set('song-a', row('song-a', 10));
    disk[failure] = true;
    const store = await start();
    await store.syncStoreReady;
    expect(store.songRecord('song-a')).toBeUndefined();
    store.setManualOffset('song-b', 400, now);
    await store.syncStoreSaved();
    expect(store.songRecord('song-b')?.manual?.ms).toBe(400);
  });

  it('keeps the value for this run when writing fails', async () => {
    disk.writeFails = true;
    const store = await start();
    await store.syncStoreReady;
    store.setManualOffset('song-a', 400, now);
    await store.syncStoreSaved();
    expect(store.songRecord('song-a')?.manual?.ms).toBe(400);
  });

  it('skips rows it cannot read without deleting them', async () => {
    const strange = [
      { v: 2, trackKey: 'newer', manual: { ms: 1 } },
      { v: 1, trackKey: 'broken', manual: { ms: 'x', baseMs: 0, epoch: 0, lyricsId: null, setAt: 1 } },
      { v: 1, trackKey: 'nan', manual: { ms: Number.NaN, baseMs: 0, epoch: 0, lyricsId: null, setAt: 1 } },
      null,
    ];
    strange.forEach((value, i) => disk.rows.set(`x${i}`, value));
    disk.rows.set('fine', row('fine', 1));
    const store = await start();
    await store.syncStoreReady;
    for (const key of ['newer', 'broken', 'nan']) expect(store.songRecord(key)).toBeUndefined();
    expect(store.songRecord('fine')?.manual?.ms).toBe(500);
    expect(disk.rows.size).toBe(5);
  });

  it('takes a measurement in beside everything else, and has it again after a restart', async () => {
    const auto: AutoSync = {
      ms: 1_310, audioKey: 'yt:song-a', lyricsId: 'L1', algo: 1, kind: 'constant', state: 'recorded', confidence: 0.8, at: 20,
      evidence: { windowsAsked: 3, wide: false, action: 'apply', windows: [] },
    };
    // Rows from before there was any evidence: read as they are, and worth what they were.
    const older = { ...row('song-a', 10), autoOff: true, rejects: [{ algo: 0, audioKey: 'yt:song-a', lyricsId: 'L1' }] };
    const { evidence: _, ...plain } = auto;
    const applied = { v: 1 as const, trackKey: 'song-b', auto: { ...plain, state: 'applied' as const } };
    disk.rows.set('song-a', older).set('song-b', applied);
    const store = await start();
    await store.syncStoreReady;
    expect(store.songRecord('song-b')).toEqual(applied);
    expect(songOffset(store.songRecord('song-b'), { audioKey: 'yt:song-a', lyricsId: 'L1', autoEnabled: true }).songMs).toBe(1_310);

    store.setAutoSync('song-a', auto);
    store.setAutoSync('song-c', auto);
    await store.syncStoreSaved();
    expect(disk.rows.get('song-a')).toEqual({ ...older, auto });

    const again = await start();
    await again.syncStoreReady;
    expect(again.songRecord('song-a')).toEqual({ ...older, auto });
    expect(again.songRecord('song-c')).toEqual({ v: 1, trackKey: 'song-c', auto });
    again.clearManualOffset('song-a');
    expect(again.songRecord('song-a')?.auto).toEqual(auto);
  });

  it('writes only the numbers and ids of the record', async () => {
    const store = await start();
    await store.syncStoreReady;
    store.setManualOffset('song-a', 1_000, { ...now, audioKey: 'yt:song-a' });
    await store.syncStoreSaved();
    const saved = disk.rows.get('song-a') as SongSyncRecord;
    expect(Object.keys(saved).sort()).toEqual(['manual', 'trackKey', 'v']);
    expect(Object.keys(saved.manual!).sort()).toEqual(['audioKey', 'baseMs', 'epoch', 'lyricsId', 'ms', 'setAt']);
  });

  it('stays out of the settings file, which keeps carrying the global value alone', async () => {
    const store = await start();
    const { startConfigSync } = await import('@/desktopConfigSync');
    const { useLyricsSettings } = await import('@/lyrics/settings');
    await store.syncStoreReady;
    const stop = startConfigSync();
    await vi.waitFor(() => expect(useLyricsSettings.getState().offsetMs).toBe(700));
    mockConfigSet.mockClear();

    store.setManualOffset('song-secret', 1_300, { ...now, audioKey: 'yt:song-secret' });
    await store.syncStoreSaved();
    expect(mockConfigSet).not.toHaveBeenCalled();
    expect(useLyricsSettings.getState().offsetMs).toBe(700);

    useLyricsSettings.getState().setOffsetMs(800);
    expect(mockConfigSet).toHaveBeenCalledTimes(1);
    const [sent] = mockConfigSet.mock.calls[0]!;
    expect(Object.keys(sent)).toEqual(['lyrics']);
    expect(Object.keys(sent.lyrics).sort()).toEqual(['disabled', 'offsetMs', 'order', 'preferSyllables']);
    expect(sent.lyrics.offsetMs).toBe(800);
    expect(JSON.stringify(sent)).not.toContain('song-secret');
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain('song-secret');
    }
    stop?.();
  });
});
