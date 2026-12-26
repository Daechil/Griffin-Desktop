import { describe, expect, it } from 'vitest';
import { adjustedLyricsPositionMs, adjustedLyricsSeekTargetSec } from '@/lyrics/settings';
import fixture from './syncOffsets12Cells.fixture.json';
import {
  addonDurationKey,
  appliedOffsetMs,
  editedManual,
  sameAudioKey,
  songOffset,
  type ManualSync,
  type SongSyncRecord,
  type SyncNow,
} from './offsets';

type Case = { name: string; record: unknown; now: unknown; expect: unknown };
const run = (c: Case) => songOffset(c.record as SongSyncRecord, c.now as SyncNow);

describe('song offset: the 12 cells', () => {
  it('covers every cell', () => {
    expect([...new Set(fixture.cells.map((c) => c.expect.cell))]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
  it.each(fixture.cells as Case[])('$name', (c) => expect(run(c)).toEqual(c.expect));
});

describe('song offset: inactive results, rejections and limits', () => {
  it.each(fixture.rules as Case[])('$name', (c) => expect(run(c)).toEqual(c.expect));

  it('is 0 without a record', () => {
    expect(songOffset(undefined, { audioKey: null, lyricsId: null, autoEnabled: true })).toEqual({
      songMs: 0,
      source: 'none',
      cell: null,
      notice: null,
    });
  });

  it('claims no difference while what plays or shows is unknown, and rests auto', () => {
    const manual: ManualSync = { ms: 300, baseMs: 23_000, epoch: 0, lyricsId: 'a', audioKey: 'yt:x', setAt: 1 };
    const unknown: SyncNow = { audioKey: null, lyricsId: null, autoEnabled: true };
    expect(songOffset({ v: 1, trackKey: 'x', manual }, unknown)).toMatchObject({ songMs: 23_300, notice: null });
    const auto = { ms: 900, audioKey: 'yt:x', lyricsId: 'a', algo: 1, kind: 'constant', state: 'applied', confidence: 1, at: 1 } as const;
    expect(songOffset({ v: 1, trackKey: 'x', auto }, unknown).songMs).toBe(0);
    expect(songOffset({ v: 1, trackKey: 'x', auto }, { ...unknown, audioKey: 'yt:x' }).songMs).toBe(0);
  });
});

describe('layers, signs and sound keys', () => {
  it.each(fixture.applied)('global $globalMs + device $deviceMs + song $songMs = $expect', (c) =>
    expect(appliedOffsetMs(c)).toBe(c.expect),
  );
  it('leaves the device layer at 0 until there is one', () => {
    expect(appliedOffsetMs({ globalMs: 500, songMs: 300 })).toBe(800);
  });
  it('keeps the signs both apps use', () => {
    for (const s of fixture.signs) {
      if (s.positionMs !== undefined) expect(adjustedLyricsPositionMs(s.positionMs, s.appliedMs)).toBe(s.expectLyricMs);
      else expect(adjustedLyricsSeekTargetSec(s.lineMs!, s.appliedMs) * 1000).toBe(s.expectSeekMs);
    }
  });
  it.each(fixture.sameAudio)('$a and $b: $same', (c) => expect(sameAudioKey(c.a, c.b)).toBe(c.same));
  it('names a sound by its rounded length, so 213.4 s and 213.6 s find the same record', () => {
    for (const k of fixture.durationKeys) expect(addonDurationKey(k.configId, k.durationSec)).toBe(k.expect);
    expect(sameAudioKey(addonDurationKey('tidal', 213.4), addonDurationKey('tidal', 213.6))).toBe(true);
  });
});

describe('editing the manual value', () => {
  const now = { audioKey: null, lyricsId: 'L1', setAt: 50 };
  const onProposal: ManualSync = { ms: 300, baseMs: 23_000, epoch: 0, lyricsId: 'L1', setAt: 1 };

  it('starts from nothing with no base, to 0.1 s and within 10 s', () => {
    expect(editedManual(undefined, 1_340, now)).toEqual({ ms: 1_300, baseMs: 0, epoch: 0, lyricsId: 'L1', setAt: 50 });
    expect(editedManual(undefined, 99_000, now).ms).toBe(10_000);
  });
  it('keeps the base under the same lyrics', () => {
    expect(editedManual(onProposal, 23_500, now)).toMatchObject({ ms: 500, baseMs: 23_000 });
  });
  it('drops the base when saved for other lyrics, which read back as just what was set', () => {
    const saved = editedManual(onProposal, 400, { ...now, lyricsId: 'L2' });
    expect(saved).toMatchObject({ ms: 400, baseMs: 0, lyricsId: 'L2' });
    const record: SongSyncRecord = { v: 1, trackKey: 'x', manual: saved };
    expect(songOffset(record, { audioKey: null, lyricsId: 'L2', autoEnabled: false })).toMatchObject({ songMs: 400, notice: null });
  });
  it('keeps what it was set against while the lyrics on screen are unknown', () => {
    expect(editedManual(onProposal, 23_500, { ...now, lyricsId: null })).toMatchObject({ ms: 500, baseMs: 23_000, lyricsId: 'L1' });
  });
  it('keeps an amount carried over from the global value under the slider', () => {
    const carry = { epoch: 1, ms: 1_000 };
    const saved = editedManual({ ms: 300, baseMs: 0, epoch: 0, lyricsId: 'L1', setAt: 1 }, 1_400, { ...now, carry });
    expect(saved).toMatchObject({ ms: 400, epoch: 0 });
    expect(editedManual(undefined, 1_400, { ...now, carry })).toMatchObject({ ms: 1_400, epoch: 1 });
  });
  it('records the sound once it is known', () => {
    expect(editedManual(undefined, 100, { ...now, audioKey: 'yt:x' }).audioKey).toBe('yt:x');
  });
});
