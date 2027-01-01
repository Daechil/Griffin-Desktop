import { create } from 'zustand';
import type { AiProviderId } from '@bitchord/shared/griffin/aiKey';
import { GUIDE_KEY, TIP_IDS, type GuideRecord, type TipId } from './firstRun';

export const GUIDE_PAGE_COUNT = 8;

/**
 * `waiting`: wants to open, once no other window is up (GuideHost).
 * `away`: stepped aside for a page's "Take me there"; not finished.
 */
export type GuidePhase = 'closed' | 'waiting' | 'open' | 'away';

interface GuideStore extends GuideRecord {
  phase: GuidePhase;
  page: number;
  awayFrom: string | null;
  awayTo: string | null;
  /** The "how to get a key" window, opened from the guide, the settings or the help page. */
  keyGuide: AiProviderId | null;
  /** The choice of AI on its own, opened from the lyrics tip. */
  chooser: boolean;
  opened: () => void;
  next: () => void;
  back: () => void;
  leaveFor: (from: string, to: string) => void;
  resume: () => void;
  replay: () => void;
  /** Start or Skip. [hasKey]: whether any AI key is saved. */
  finish: (hasKey: boolean) => void;
  askedAboutAi: () => void;
  keySaved: () => void;
  withoutKey: () => void;
  openKeyGuide: (provider: AiProviderId) => void;
  closeKeyGuide: () => void;
  setChooser: (open: boolean) => void;
  closeTip: (id: TipId) => void;
  resetTips: () => void;
}

/** What someone who should see nothing has; also what a damaged record reads as. */
const QUIET: GuideRecord = { state: 'done', closedTips: [...TIP_IDS], aiAsked: false, aiSkipped: false };

function readRecord(): GuideRecord {
  try {
    const raw = JSON.parse(localStorage.getItem(GUIDE_KEY) ?? 'null') as Partial<GuideRecord> | null;
    if (!raw || (raw.state !== 'pending' && raw.state !== 'done')) return QUIET;
    return {
      state: raw.state,
      closedTips: TIP_IDS.filter((id) => Array.isArray(raw.closedTips) && raw.closedTips.includes(id)),
      aiAsked: raw.aiAsked === true,
      aiSkipped: raw.aiSkipped === true,
    };
  } catch {
    return QUIET;
  }
}

const SESSION = { phase: 'closed', page: 0, awayFrom: null, awayTo: null, keyGuide: null, chooser: false } as const;

export const useGuide = create<GuideStore>()((set, get) => {
  const keep = (patch: Partial<GuideRecord>) => {
    set(patch);
    const { state, closedTips, aiAsked, aiSkipped } = get();
    try {
      localStorage.setItem(GUIDE_KEY, JSON.stringify({ state, closedTips, aiAsked, aiSkipped } satisfies GuideRecord));
    } catch {
      // Blocked or full storage: it holds for this session.
    }
  };
  const turn = (by: number) => set((s) => ({ page: Math.min(GUIDE_PAGE_COUNT - 1, Math.max(0, s.page + by)) }));

  return {
    ...readRecord(),
    ...SESSION,
    opened: () => set({ phase: 'open' }),
    next: () => turn(1),
    back: () => turn(-1),
    leaveFor: (awayFrom, awayTo) => set({ phase: 'away', awayFrom, awayTo }),
    resume: () => set({ phase: 'waiting', awayFrom: null, awayTo: null }),
    replay: () => set({ phase: 'waiting', page: 0, awayFrom: null, awayTo: null }),
    finish: (hasKey) => {
      set({ ...SESSION });
      keep({ state: 'done', aiSkipped: !hasKey });
    },
    askedAboutAi: () => keep({ aiAsked: true }),
    keySaved: () => keep({ aiSkipped: false }),
    withoutKey: () => keep({ aiSkipped: true }),
    openKeyGuide: (keyGuide) => set({ keyGuide }),
    closeKeyGuide: () => set({ keyGuide: null }),
    setChooser: (chooser) => set({ chooser }),
    closeTip: (id) => {
      if (!get().closedTips.includes(id)) keep({ closedTips: [...get().closedTips, id] });
    },
    resetTips: () => keep({ closedTips: [] }),
  };
});

/** Takes up what ./boot decided: an unfinished guide is due, whichever launch it began on. */
export function adoptFirstRun(): void {
  const record = readRecord();
  useGuide.setState({ ...record, ...(record.state === 'pending' && { phase: 'waiting' as const }) });
}

/** The guide's windows take every key: the player's shortcuts rest meanwhile. */
export function guideTakesKeys(): boolean {
  const { phase, keyGuide, chooser } = useGuide.getState();
  return phase === 'open' || keyGuide !== null || chooser;
}

/** For tests: forget this session, as a restart would. */
export function resetGuideForTests(): void {
  useGuide.setState({ ...readRecord(), ...SESSION });
}
