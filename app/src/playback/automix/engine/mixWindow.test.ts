// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { analyzer } from '../analysis/analyzer';
import { detectIntroOutro } from '../analysis/energy';
import type { TrackAnalysis } from '../analysis/types';
import { buildMixTransitionView } from '../mixOverview';
import { AutoDJ, type AutomixHost } from './autodj';
import type { Deck } from './deck';
import { gridOf } from './grid';
import { LAST_PART_SHARE, planOutgoingCrossfadeWindow, planOutgoingGridWindow } from './mixWindow';
import { Timeline } from './timeline';
import { scheduleTransition } from './transition-scheduler';

function makeAnalysis(id: string, overrides: Partial<TrackAnalysis> = {}): TrackAnalysis {
  const bpm = overrides.bpm === undefined ? 120 : overrides.bpm;
  const durationSec = overrides.durationSec ?? 240;
  return {
    fileKey: id,
    path: `youtube:${id}`,
    tags: { title: id, artist: 'Artist' },
    durationSec,
    bpm,
    beatIntervalSec: bpm ? 60 / bpm : null,
    firstDownbeatSec: bpm ? 0.5 : null,
    gridConfidence: 0.9,
    camelot: null,
    keyName: null,
    keyConfidence: 0,
    energy: 0.7,
    energyCurve: [],
    introEndSec: 8,
    outroStartSec: durationSec - 24,
    analysisVersion: 8,
    ...overrides,
  };
}

function makeTrack(id: string, durationSec: number): Track {
  return {
    videoId: id,
    title: id,
    artists: [{ name: 'Artist', id: `art-${id}` }],
    album: { name: 'Album', id: `alb-${id}` },
    durationSec,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

function mockAudioParam() {
  return {
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    setValueCurveAtTime: vi.fn(),
  };
}

function makeMockDeck(id: string, durationSec: number, posSec: number, ctxTime = 10): Deck {
  const timeline = new Timeline();
  timeline.add({ output: ctxTime, input: posSec, rate: 1, active: true });
  return {
    id,
    ctx: { currentTime: ctxTime } as unknown as AudioContext,
    audio: { currentTime: posSec, duration: durationSec, paused: false, ended: false, playbackRate: 1 } as unknown as HTMLAudioElement,
    durationSec,
    scheduleAhead: 0.17,
    expectedTrackTime: posSec,
    isPlaying: true,
    timeline,
    gain: { gain: mockAudioParam() },
    sweep: {
      highpass: { frequency: mockAudioParam() },
      lowpass: { frequency: mockAudioParam() },
    },
    eq: {
      setGainAt: vi.fn(),
      rampGain: vi.fn(),
      reset: vi.fn(),
    },
    anchor: vi.fn(),
    lock: vi.fn(),
    setVolume: vi.fn(),
    setRate: vi.fn(),
    playAt: vi.fn(),
    pauseAt: vi.fn(),
    cancel: vi.fn(),
    resetSweep: vi.fn(),
  } as unknown as Deck;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('outgoing last-quarter mix window (BitChord-PC 131a06fc)', () => {
  it('ignores a mid-song energy dip at 50% in detectIntroOutro', () => {
    // 240s track with 1s windows: full energy only up to 120s, low energy after
    const curve = Array.from({ length: 240 }, (_, i) => (i < 120 ? 0.9 : 0.2));
    const { outroStartSec } = detectIntroOutro(curve, 1, 240);
    expect(outroStartSec).toBe(240);

    // Genuine outro at 210s (87.5%) is preserved
    const realOutroCurve = Array.from({ length: 240 }, (_, i) => (i < 210 ? 0.9 : 0.2));
    expect(detectIntroOutro(realOutroCurve, 1, 240).outroStartSec).toBe(210);
  });

  it('starts every automatic mix at or after 75% and never runs past track end (including cached 50% outro and short songs)', () => {
    for (const durationSec of [40, 90, 180, 240, 420]) {
      for (const share of [0, 0.3, 0.5, 0.7, 0.77, 0.9]) {
        const outroStartSec = share * durationSec;
        for (const bpm of [90, 120, 150]) {
          const grid = gridOf(makeAnalysis('a', { durationSec, bpm, outroStartSec }))!;
          for (const bars of [16, 8, 4]) {
            const w = planOutgoingGridWindow(grid, outroStartSec, durationSec, bars);
            expect(w.startSec, `grid ${durationSec}s ${bpm}bpm outro=${share} bars=${bars}`).toBeGreaterThanOrEqual(
              LAST_PART_SHARE * durationSec - 1e-6,
            );
            expect(w.startSec + w.blendInputSec).toBeLessThanOrEqual(durationSec + 1e-6);
            expect(w.blendInputSec).toBeGreaterThan(0);
          }
        }
        const cf = planOutgoingCrossfadeWindow(outroStartSec, durationSec);
        expect(cf.startSec, `crossfade ${durationSec}s outro=${share}`).toBeGreaterThanOrEqual(
          LAST_PART_SHARE * durationSec - 1e-6,
        );
        expect(cf.startSec + cf.blendInputSec).toBeLessThanOrEqual(durationSec + 1e-6);
        expect(cf.blendInputSec).toBeGreaterThan(0);
      }
    }
  });

  it('ignores a cached 50% outro in scheduleTransition (blend, filter, and weak-grid crossfade)', () => {
    const outBlend = makeAnalysis('out', { durationSec: 240, bpm: 120, outroStartSec: 120 });
    const inBlend = makeAnalysis('in', { durationSec: 200, bpm: 120 });
    const pBlend = scheduleTransition({
      from: makeMockDeck('A', 240, 20),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outBlend,
      toAnalysis: inBlend,
      bars: 16,
    });
    expect(pBlend.style).toBe('blend');
    expect(pBlend.mixOutTrackTime).toBeGreaterThanOrEqual(180);
    expect(pBlend.mixOutTrackTime + pBlend.durationSec).toBeLessThanOrEqual(240);

    // Filter mix (tempos too far apart to beatmatch)
    const pFilter = scheduleTransition({
      from: makeMockDeck('A', 240, 20),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outBlend,
      toAnalysis: makeAnalysis('in-wide', { durationSec: 200, bpm: 90 }),
      bars: 16,
    });
    expect(pFilter.style).toBe('filter');
    expect(pFilter.mixOutTrackTime).toBeGreaterThanOrEqual(180);
    expect(pFilter.mixOutTrackTime + pFilter.durationSec).toBeLessThanOrEqual(240);

    // Weak grid crossfade
    const outWeak = makeAnalysis('out-weak', {
      durationSec: 240,
      bpm: 120,
      gridConfidence: 0.05,
      outroStartSec: 120,
    });
    const pWeak = scheduleTransition({
      from: makeMockDeck('A', 240, 20),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outWeak,
      toAnalysis: inBlend,
      bars: 16,
    });
    expect(pWeak.style).toBe('crossfade');
    expect(pWeak.mixOutTrackTime).toBeGreaterThanOrEqual(180);
    expect(pWeak.mixOutTrackTime + pWeak.durationSec).toBeLessThanOrEqual(240);
  });

  it('shortens blends on short songs (grid and weak grid) so they stay inside [75%, end]', () => {
    // 40s song at 120 BPM (requested 16 bars = 32s cannot fit in the 10s last quarter)
    const outShort = makeAnalysis('short', { durationSec: 40, bpm: 120, outroStartSec: 20 });
    const inTrack = makeAnalysis('in', { durationSec: 200, bpm: 120 });
    const pShort = scheduleTransition({
      from: makeMockDeck('A', 40, 5),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outShort,
      toAnalysis: inTrack,
      bars: 16,
    });
    expect(pShort.mixOutTrackTime).toBeGreaterThanOrEqual(30);
    expect(pShort.mixOutTrackTime + pShort.durationSec).toBeLessThanOrEqual(40);
    expect(pShort.durationSec).toBeLessThan(10);

    // 40s song at 90 BPM (no 8-bar phrase boundary exists inside [30, 39.7])
    const outShort90 = makeAnalysis('short90', { durationSec: 40, bpm: 90, outroStartSec: 20 });
    const pShort90 = scheduleTransition({
      from: makeMockDeck('A', 40, 5),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outShort90,
      toAnalysis: makeAnalysis('in90', { durationSec: 200, bpm: 90 }),
      bars: 16,
    });
    expect(pShort90.mixOutTrackTime).toBeGreaterThanOrEqual(30);
    expect(pShort90.mixOutTrackTime + pShort90.durationSec).toBeLessThanOrEqual(40);

    // 40s weak-grid song (12s crossfade must shorten to fit [30, 39.7])
    const outWeakShort = makeAnalysis('short-weak', {
      durationSec: 40,
      bpm: null,
      gridConfidence: 0,
      outroStartSec: 20,
    });
    const pWeakShort = scheduleTransition({
      from: makeMockDeck('A', 40, 5),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outWeakShort,
      toAnalysis: inTrack,
      bars: 16,
    });
    expect(pWeakShort.style).toBe('crossfade');
    expect(pWeakShort.mixOutTrackTime).toBeGreaterThanOrEqual(30);
    expect(pWeakShort.mixOutTrackTime + pWeakShort.durationSec).toBeLessThanOrEqual(40);
    expect(pWeakShort.durationSec).toBeLessThan(12);
  });

  it('still starts at once when forceNow is true (blend, filter, and weak grid)', () => {
    const outGrid = makeAnalysis('out', { durationSec: 240, bpm: 120, outroStartSec: 220 });
    const pBlendNow = scheduleTransition({
      from: makeMockDeck('A', 240, 20),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outGrid,
      toAnalysis: makeAnalysis('in', { durationSec: 200, bpm: 120 }),
      bars: 16,
      forceNow: true,
    });
    expect(pBlendNow.mixOutTrackTime).toBeLessThan(25);
    expect(pBlendNow.mixOutTrackTime).toBeGreaterThanOrEqual(20);

    const pFilterNow = scheduleTransition({
      from: makeMockDeck('A', 240, 20),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: outGrid,
      toAnalysis: makeAnalysis('in-wide', { durationSec: 200, bpm: 90 }),
      bars: 16,
      forceNow: true,
    });
    expect(pFilterNow.style).toBe('filter');
    expect(pFilterNow.mixOutTrackTime).toBeLessThan(25);

    const pWeakNow = scheduleTransition({
      from: makeMockDeck('A', 240, 20),
      to: makeMockDeck('B', 200, 0),
      fromAnalysis: makeAnalysis('out-weak', { durationSec: 240, gridConfidence: 0.05, outroStartSec: 220 }),
      toAnalysis: makeAnalysis('in', { durationSec: 200, bpm: 120 }),
      bars: 16,
      forceNow: true,
    });
    expect(pWeakNow.style).toBe('crossfade');
    expect(pWeakNow.mixOutTrackTime).toBeLessThan(25);
  });

  it('keeps AutoDJ seek-bar window, transition-scheduler start/end, and mixOverview in exact agreement', () => {
    const cases: { name: string; out: TrackAnalysis; inn: TrackAnalysis }[] = [
      {
        name: 'blend with 50% outro',
        out: makeAnalysis('out-blend', { durationSec: 240, bpm: 120, outroStartSec: 120 }),
        inn: makeAnalysis('in-blend', { durationSec: 200, bpm: 120 }),
      },
      {
        name: 'short song blend',
        out: makeAnalysis('out-short', { durationSec: 40, bpm: 120, outroStartSec: 20 }),
        inn: makeAnalysis('in-short', { durationSec: 200, bpm: 120 }),
      },
      {
        name: 'filter mix with 50% outro',
        out: makeAnalysis('out-filter', { durationSec: 240, bpm: 120, outroStartSec: 120 }),
        inn: makeAnalysis('in-filter', { durationSec: 200, bpm: 90 }),
      },
      {
        name: 'weak grid crossfade with 50% outro',
        out: makeAnalysis('out-weak', { durationSec: 240, bpm: 120, gridConfidence: 0.05, outroStartSec: 120 }),
        inn: makeAnalysis('in-weak', { durationSec: 200, bpm: 120 }),
      },
    ];

    for (const c of cases) {
      vi.spyOn(analyzer, 'get').mockImplementation((id) => {
        if (id === c.out.fileKey) return c.out;
        if (id === c.inn.fileKey) return c.inn;
        return null;
      });
      const front = makeMockDeck('A', c.out.durationSec, 5, 10);
      const back = makeMockDeck('B', c.inn.durationSec, 0, 10);
      const dj = new AutoDJ({
        ctx: front.ctx,
        front: () => front,
        back: () => back,
      } as unknown as AutomixHost);
      Object.assign(dj, { nextKey: c.inn.fileKey });
      (dj as unknown as { timeToMixOut(cur: TrackAnalysis): number }).timeToMixOut(c.out);
      const win = dj.snapshot.window!;

      const scheduled = scheduleTransition({
        from: makeMockDeck('A', c.out.durationSec, 5, 10),
        to: makeMockDeck('B', c.inn.durationSec, 0, 10),
        fromAnalysis: c.out,
        toAnalysis: c.inn,
        bars: dj.transitionBars,
      });

      const overview = buildMixTransitionView({
        outTrack: makeTrack(c.out.fileKey, c.out.durationSec),
        inTrack: makeTrack(c.inn.fileKey, c.inn.durationSec),
        outAnalysis: c.out,
        inAnalysis: c.inn,
        automixState: null,
        automixBars: dj.transitionBars,
      })!;

      expect(win.startSec, `${c.name}: autodj === scheduler start`).toBeCloseTo(scheduled.mixOutTrackTime, 6);
      expect(win.endSec, `${c.name}: autodj === scheduler end`).toBeCloseTo(
        scheduled.mixOutTrackTime + scheduled.durationSec,
        6,
      );
      expect(overview.outStart, `${c.name}: overview === scheduler start`).toBeCloseTo(scheduled.mixOutTrackTime, 6);
      expect(overview.outEnd, `${c.name}: overview === scheduler end`).toBeCloseTo(
        scheduled.mixOutTrackTime + scheduled.durationSec,
        6,
      );
    }
  });
});
