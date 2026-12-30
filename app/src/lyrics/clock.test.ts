import { describe, expect, it } from 'vitest';
import { LyricClock } from './clock';

// Ported from the native app's LyricClockTest.kt.

const FRAME_MS = 1000 / 60;

/** A small seeded generator, so a failure reproduces. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A song read every 500 ms, each reading stamped when taken and delivered up to [maxDelayMs] later. */
class Playback {
  report: number;
  sampledAt: number;
  private nextPollMs = 0;
  private inFlight: { arrives: number; reading: number; at: number }[] = [];
  private random: () => number;

  constructor(
    readonly startMs = 44_500,
    readonly rate = 1,
    readonly maxDelayMs = 60,
    readonly stamped = true,
    seed = 7,
  ) {
    this.report = startMs;
    this.sampledAt = stamped ? 0 : Number.NaN;
    this.random = seeded(seed);
  }

  trueAt(nowMs: number) {
    return this.startMs + nowMs * this.rate;
  }

  deliver(nowMs: number) {
    while (this.nextPollMs <= nowMs) {
      this.inFlight.push({
        arrives: this.nextPollMs + this.random() * this.maxDelayMs,
        reading: Math.trunc(this.trueAt(this.nextPollMs)),
        at: this.nextPollMs,
      });
      this.nextPollMs += 500;
    }
    this.inFlight.sort((a, b) => a.arrives - b.arrives);
    while (this.inFlight.length && this.inFlight[0]!.arrives <= nowMs) {
      const { reading, at } = this.inFlight.shift()!;
      this.report = reading;
      if (this.stamped) this.sampledAt = at;
    }
  }
}

function run(playback: Playback, seconds: number, maxStallMs = 0, seed = 11) {
  const random = seeded(seed);
  const clock = new LyricClock(playback.startMs);
  const frames: number[] = [];
  const shown: number[] = [];
  const truth: number[] = [];
  let now = 0;
  while (now <= seconds * 1000) {
    playback.deliver(now);
    frames.push(now);
    shown.push(clock.frame(now, playback.report, playback.sampledAt, 0));
    truth.push(playback.trueAt(now));
    now += FRAME_MS;
    if (maxStallMs > 0 && random() < 0.02) now += random() * maxStallMs;
  }
  return { frames, shown, truth };
}

function neverBack({ frames, shown }: ReturnType<typeof run>) {
  for (let i = 1; i < shown.length; i++) {
    if (shown[i]! < shown[i - 1]!) throw new Error(`went back at ${frames[i]}`);
  }
}

describe('LyricClock', () => {
  for (const seed of [7, 19, 42, 101, 2024]) {
    it(`never moves the words back on late readings (seed ${seed})`, () => {
      neverBack(run(new Playback(44_500, 1, 800, true, seed), 90, 600, seed + 4));
    });
  }

  it('keeps late readings from pulling the words off the song', () => {
    const r = run(new Playback(44_500, 1, 800), 60, 600);
    r.frames.forEach((at, i) => {
      if (at < 2000) return;
      expect(Math.abs(r.shown[i]! - r.truth[i]!)).toBeLessThan(40);
    });
  });

  it('never stalls the words', () => {
    const r = run(new Playback(44_500, 1, 800), 60);
    const window = 15;
    for (let i = window; i < r.shown.length; i++) {
      const moved = r.shown[i]! - r.shown[i - window]!;
      const elapsed = r.frames[i]! - r.frames[i - window]!;
      expect(moved).toBeGreaterThanOrEqual(elapsed * 0.5);
    }
  });

  it('never goes back on unstamped readings', () => {
    neverBack(run(new Playback(44_500, 1, 800, false), 60, 600));
  });

  it('learns a faster playback rate', () => {
    const r = run(new Playback(44_500, 1.25, 300), 30);
    r.frames.forEach((at, i) => {
      if (at < 4000) return;
      expect(Math.abs(r.shown[i]! - r.truth[i]!)).toBeLessThan(40);
    });
    neverBack(r);
  });

  it('jumps on an announced seek', () => {
    const clock = new LyricClock(10_000);
    let now = 0;
    let shown = 0;
    while (now <= 3000) {
      const taken = Math.floor(now / 500) * 500;
      shown = clock.frame(now, 10_000 + taken, taken, 0);
      now += FRAME_MS;
    }
    // Seek to 60 s, announced.
    const seekAt = now;
    while (now <= seekAt + 1000) {
      const taken = Math.floor(now / 500) * 500;
      shown = clock.frame(now, 60_000 + Math.max(0, taken - seekAt), Math.max(taken, seekAt), 1);
      now += FRAME_MS;
    }
    expect(Math.abs(shown - (60_000 + (now - FRAME_MS - seekAt)))).toBeLessThan(100);
  });
});

/**
 * As both lyrics views feed it: the song read on every frame, in whole
 * milliseconds. [rateAt] is how fast it plays at a time; [offBy] is how far a
 * reading is from the truth.
 */
function runEveryFrame(
  rateAt: (nowMs: number) => number,
  seconds: number,
  { offBy = () => 0, seekAtMs = Infinity, seekTo = 0 }: { offBy?: () => number; seekAtMs?: number; seekTo?: number } = {},
) {
  const clock = new LyricClock(44_500);
  const frames: number[] = [];
  const shown: number[] = [];
  const truth: number[] = [];
  let at = 44_500;
  let jumps = 0;
  for (let now = 0; now <= seconds * 1000; now += FRAME_MS) {
    if (!jumps && now >= seekAtMs) {
      at = seekTo;
      jumps = 1;
    }
    frames.push(now);
    truth.push(at);
    shown.push(clock.frame(now, Math.trunc(at + offBy()), now, jumps));
    at += FRAME_MS * rateAt(now);
  }
  /** The furthest the words were from the song between two times. */
  const worst = (fromMs: number, toMs = Infinity) =>
    Math.max(...frames.map((f, i) => (f >= fromMs && f <= toMs ? Math.abs(shown[i]! - truth[i]!) : 0)));
  return { frames, shown, truth, worst };
}

// GRIFFIN: read on every frame, the rate was never learned and the words of a song at 1.15× stayed 93 ms late.
describe('LyricClock, read on every frame', () => {
  it('is on the song at 1.15×, not a tenth of a second behind it', () => {
    const r = runEveryFrame(() => 1.15, 20);
    expect(r.worst(3000)).toBeLessThan(10);
    neverBack(r);
  });

  it('catches up when AutoMix speeds a playing song up', () => {
    const r = runEveryFrame((now) => (now < 5000 ? 1 : 1.15), 20);
    expect(r.worst(9000)).toBeLessThan(10);
    neverBack(r);
  });

  it('stays on the song while it eases from 1.15× back to 1×', () => {
    const r = runEveryFrame((now) => 1 + 0.15 * Math.min(1, Math.max(0, (13_000 - now) / 8000)), 20);
    expect(r.worst(3000)).toBeLessThan(20);
    expect(r.worst(16_000)).toBeLessThan(5);
    neverBack(r);
    // Nor does it show: in no quarter of a second do the words stall or rush.
    const window = 15;
    for (let i = r.frames.findIndex((f) => f >= 3000) + window; i < r.shown.length; i++) {
      const pace = (r.shown[i]! - r.shown[i - window]!) / (r.truth[i]! - r.truth[i - window]!);
      expect(Math.abs(pace - 1)).toBeLessThan(0.05);
    }
  });

  for (const [name, seekTo] of [['ahead', 120_000], ['back', 10_000], ['by less than a line', 53_000]] as const) {
    it(`is on the song after a seek ${name} at 1.15×`, () => {
      const r = runEveryFrame(() => 1.15, 20, { seekAtMs: 8000, seekTo });
      expect(r.worst(3000, 7990)).toBeLessThan(10);
      expect(r.worst(8000 + 400)).toBeLessThan(10);
    });
  }

  // A sound that starts late or runs dry for a moment stands still; that says nothing of how fast it plays.
  for (const [name, fromMs, toMs] of [['at its start', 0, 200], ['in the middle', 5000, 5300]] as const) {
    it(`does not take a short stop ${name} for slower playing`, () => {
      const r = runEveryFrame((now) => (now >= fromMs && now < toMs ? 0 : 1), 20);
      expect(r.worst(toMs + 1200)).toBeLessThan(40);
      neverBack(r);
    });
  }

  it('is not thrown off by readings that are a little off', () => {
    const random = seeded(5);
    const r = runEveryFrame(() => 1, 60, { offBy: () => (random() - 0.5) * 20 });
    expect(r.worst(0)).toBeLessThan(25);
  });
});
