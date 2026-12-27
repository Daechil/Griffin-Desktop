/**
 * One model at a time: each holds some 360 MB while it runs. AutoMix's analyzer
 * always comes first, whichever song it is on; measuring the lyrics takes what
 * is left and makes way at once.
 */

/** The analyzer waits this long for the other's worker to end, and then goes ahead all the same. */
const MAKE_WAY_MS = 900;

let analysing = false;
let restingUntil = 0;
let measuring: { stop: () => void; left: Promise<void> } | null = null;

export const modelGate = {
  // ---- For the analyzer ----

  /** It has begun on its queue: nobody else starts until [free]. */
  hold(): void {
    analysing = true;
  },
  /** It is about to run a model, not just to find an analysis it kept: whoever has one running ends it. */
  async clear(): Promise<void> {
    if (!measuring) return;
    try {
      measuring.stop();
    } catch {
      // Whatever went wrong there, the analyzer goes ahead.
    }
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([measuring.left, new Promise((resolve) => (timer = setTimeout(resolve, MAKE_WAY_MS)))]);
    clearTimeout(timer!);
  },
  free(): void {
    analysing = false;
  },
  /** Something failed, perhaps because YouTube refuses to serve: nobody else asks it for as long either. */
  rest(ms: number): void {
    restingUntil = Math.max(restingUntil, Date.now() + ms);
  },

  // ---- For the lyrics ----

  /** Nothing is to be asked of YouTube for now. For what runs no model and so needs no gate. */
  resting: () => Date.now() < restingUntil,

  /** Takes the gate and returns what gives it back, or null while it is not to be had. [stop] is called when the analyzer needs it. */
  enter(stop: () => void): (() => void) | null {
    if (analysing || measuring || modelGate.resting()) return null;
    let leave!: () => void;
    const mine = { stop, left: new Promise<void>((resolve) => (leave = resolve)) };
    measuring = mine;
    return () => {
      if (measuring === mine) measuring = null;
      leave();
    };
  },
};
