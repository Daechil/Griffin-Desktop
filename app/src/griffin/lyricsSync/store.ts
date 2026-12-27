import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { create } from 'zustand';
import { editedManual, type AudioDelta, type AutoSync, type CarriedOver, type ManualSync, type SongSyncRecord } from './offsets';

/**
 * The per-song sync records: on disk in IndexedDB, and whole in memory, where
 * the lyrics' frame loop reads them without waiting. Numbers and ids only, and
 * only on this computer: desktopConfigSync carries the global value and nothing
 * from here. With no readable database every song's value is 0, as before
 * there were any.
 */

const DB_NAME = 'griffin-lyrics-sync';
const MAX_SONGS = 5_000;

interface SyncDB extends DBSchema {
  /** Keyed by SongSyncRecord.trackKey. */
  songs: { key: string; value: SongSyncRecord };
}

let dbPromise: Promise<IDBPDatabase<SyncDB>> | null = null;

function getDb(): Promise<IDBPDatabase<SyncDB>> {
  dbPromise ??= openDB<SyncDB>(DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore('songs');
    },
  }).catch((error: unknown) => {
    dbPromise = null; // the next write tries again
    throw error;
  });
  return dbPromise;
}

/** The copy in memory, for components; the frame loop uses [songRecord]. */
export const useSyncRecords = create<{ records: ReadonlyMap<string, SongSyncRecord> }>()(() => ({ records: new Map() }));

export const songRecord = (trackKey: string): SongSyncRecord | undefined => useSyncRecords.getState().records.get(trackKey);

type Change = (record: SongSyncRecord | undefined) => SongSyncRecord | undefined;

/** Made before the disk answered: applied again on what it held. Null once it has. */
let early: [string, Change][] | null = [];

let saving: Promise<void> = Promise.resolve();
/** Settles when every change so far has been written, or has failed to be. */
export const syncStoreSaved = () => syncStoreReady.then(() => saving);

/** One after another, so the last value set is the last one written. */
function save(write: (db: IDBPDatabase<SyncDB>) => Promise<unknown>) {
  saving = saving
    .then(async () => void (await write(await getDb())))
    // The value still holds until the app closes. Nothing about the song goes in the log.
    .catch((error: unknown) => console.warn('Lyrics sync: could not save', error instanceof Error ? error.name : ''));
}

const touchedAt = (r: SongSyncRecord) => Math.max(r.manual?.setAt ?? 0, r.auto?.at ?? 0, ...(r.deltas ?? []).map((d) => d.at));

/** Applies [changes] to [records], drops the oldest songs past the limit, and writes what became of each. */
function commit(records: Map<string, SongSyncRecord>, changes: [string, Change][]) {
  const touched = new Set<string>();
  for (const [key, change] of changes) {
    const next = change(records.get(key));
    if (next) records.set(key, next);
    else records.delete(key);
    touched.add(key);
  }
  if (records.size > MAX_SONGS) {
    const oldest = [...records.values()].sort((a, b) => touchedAt(a) - touchedAt(b)).slice(0, records.size - MAX_SONGS);
    for (const { trackKey } of oldest) {
      records.delete(trackKey);
      touched.add(trackKey);
    }
  }
  useSyncRecords.setState({ records });
  if (early) return; // written once the disk has been read, so nothing unread is overwritten
  for (const key of touched) {
    const record = records.get(key);
    save((db) => (record ? db.put('songs', record, key) : db.delete('songs', key)));
  }
}

function update(trackKey: string, change: Change) {
  if (!trackKey) return;
  early?.push([trackKey, change]);
  commit(new Map(useSyncRecords.getState().records), [[trackKey, change]]);
}

/** Puts the song's whole value at [songMs] by hand. 0 is a value too: it is not the same as having none. */
export function setManualOffset(
  trackKey: string,
  songMs: number,
  now: { audioKey: string | null; lyricsId: string | null; carry?: CarriedOver | null },
) {
  const setAt = Date.now();
  update(trackKey, (record) => ({ ...(record ?? { v: 1, trackKey }), manual: editedManual(record?.manual, songMs, { ...now, setAt }) }));
}

/** Takes the manual value away, which leaves the song to its automatic value, or to none. */
export function clearManualOffset(trackKey: string) {
  update(trackKey, (record) => {
    if (!record) return undefined;
    const { manual: _gone, ...rest } = record;
    return rest.auto || rest.autoOff || rest.rejects?.length || rest.deltas?.length ? rest : undefined;
  });
}

/** Writes down the song's last measurement. What was set by hand, and everything else, stays. */
export function setAutoSync(trackKey: string, auto: AutoSync) {
  update(trackKey, (record) => ({ ...(record ?? { v: 1, trackKey }), auto }));
}

/** Changes what is known of the differences between the song's sounds. */
export function updateDeltas(trackKey: string, change: (deltas: readonly AudioDelta[]) => AudioDelta[]) {
  update(trackKey, (record) => {
    const { deltas = [], ...rest } = record ?? { v: 1 as const, trackKey };
    const next = change(deltas);
    if (next.length) return { ...rest, deltas: next };
    return rest.manual || rest.auto || rest.autoOff || rest.rejects?.length ? rest : undefined;
  });
}

/** Whether automatic values apply at all. Off until there is a setting for it: nothing puts a result in force before that either. */
export const useAutoSync = create<{ on: boolean }>()(() => ({ on: false }));

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isManual(value: unknown): value is ManualSync {
  const m = value as Partial<ManualSync> | null | undefined;
  return (
    !!m &&
    [m.ms, m.baseMs, m.epoch, m.setAt].every(isNumber) &&
    (m.lyricsId === null || typeof m.lyricsId === 'string') &&
    (m.audioKey === undefined || typeof m.audioKey === 'string')
  );
}

/** A row this version understands. Others are left on disk, unread. */
function isRecord(value: unknown): value is SongSyncRecord {
  const r = value as Partial<SongSyncRecord> | null | undefined;
  return (
    !!r &&
    r.v === 1 &&
    typeof r.trackKey === 'string' &&
    (r.manual === undefined || isManual(r.manual)) &&
    (r.auto === undefined || (isNumber(r.auto?.ms) && isNumber(r.auto.at) && typeof r.auto.audioKey === 'string')) &&
    (r.rejects === undefined || Array.isArray(r.rejects)) &&
    (r.deltas === undefined || (Array.isArray(r.deltas) && r.deltas.every((d) => isNumber(d?.ms) && isNumber(d.at) && typeof d.toAudio === 'string')))
  );
}

async function load() {
  let rows: unknown[] = [];
  try {
    rows = await (await getDb()).getAll('songs');
  } catch {
    // Unreadable: every song stays at 0, and what is set from here on is still kept in memory.
  }
  const changes = early ?? [];
  early = null;
  commit(new Map(rows.filter(isRecord).map((r) => [r.trackKey, r])), changes);
}

/** Settles once the disk has been read, or could not be. */
export const syncStoreReady: Promise<void> = load();
