import { useEffect, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { useT } from '@/i18n';
import { useUi } from '@/state/ui';
import { refreshAiKeys, useAiKeys } from './aiKeys';
import { TIP_IDS, type TipId } from './firstRun';
import { useGuide } from './guideStore';
import { useOtherWindowOpen } from './otherWindow';

/** New tips a session may show; one seen before in it doesn't count again. */
const MAX_NEW = 2;
const LYRICS_TIP_MS = 6000;

interface TipsState {
  /** The tips whose screens are open and whose conditions hold. */
  wanted: readonly { at: symbol; id: TipId }[];
  /** Shown this session. */
  seen: readonly TipId[];
  /** The one allowed to show; it still hides under another window. */
  active: TipId | null;
}

const useTips = create<TipsState>()(() => ({ wanted: [], seen: [], active: null }));

/** One tip at a time: the one there stays, else the most important that may still show. */
function settle(): void {
  const { wanted, seen, active } = useTips.getState();
  const { closedTips } = useGuide.getState();
  const may = (id: TipId) =>
    wanted.some((tip) => tip.id === id) && !closedTips.includes(id) && (seen.includes(id) || seen.length < MAX_NEW);
  const next = active && may(active) ? active : (TIP_IDS.find(may) ?? null);
  if (next !== active) useTips.setState({ active: next });
}
useGuide.subscribe((s, before) => {
  if (s.closedTips !== before.closedTips) settle();
});

/** "Show screen tips again": all of them, as if the app had just started; the word on AI too, for someone without a key. */
export async function showTipsAgain(): Promise<void> {
  useTips.setState({ seen: [], active: null });
  useGuide.getState().resetTips();
  // Nothing may have asked yet this session which keys there are.
  if (!(await refreshAiKeys())) return;
  const { claude, gemini } = useAiKeys.getState();
  if (!claude && !gemini) useGuide.getState().withoutKey();
}

/** For tests: what a restart does to the count. */
export function resetTipsForTests(): void {
  useTips.setState({ seen: [], active: null });
  settle();
}

function useTipTurn(id: TipId | null, wanted: boolean): boolean {
  const busy = useOtherWindowOpen();
  const guiding = useGuide((s) => s.phase !== 'closed');
  const active = useTips((s) => id !== null && s.active === id);
  useEffect(() => {
    if (!id || !wanted) return;
    const at = Symbol(id);
    useTips.setState((s) => ({ wanted: [...s.wanted, { at, id }] }));
    settle();
    return () => {
      useTips.setState((s) => ({ wanted: s.wanted.filter((tip) => tip.at !== at) }));
      settle();
    };
  }, [id, wanted]);
  const visible = active && wanted && !busy && !guiding;
  useEffect(() => {
    if (visible && id) useTips.setState((s) => (s.seen.includes(id) ? s : { seen: [...s.seen, id] }));
  }, [visible, id]);
  return visible;
}

export interface TipProps {
  id: TipId;
  title?: string;
  text: ReactNode;
  /** The screen's own condition. */
  when?: boolean;
  /** Belongs to the full-screen player; other tips wait beneath it. */
  inFullScreen?: boolean;
  action?: { label: string; run: () => void };
  /** Goes by itself after this long, counting as seen. */
  closeAfterMs?: number;
  /** Where it sits, for one that floats; a card in the page's flow without it. */
  className?: string;
}

/** A tip shown once: until "Got it", and again next time if the screen was left first. */
export function Tip({ id, title, text, when = true, inFullScreen = false, action, closeAfterMs, className }: TipProps) {
  const t = useT();
  const fullScreen = useUi((s) => s.fullScreen);
  const visible = useTipTurn(id, when && (inFullScreen || !fullScreen));
  const closeTip = useGuide((s) => s.closeTip);

  useEffect(() => {
    if (!visible || !closeAfterMs) return;
    const timer = setTimeout(() => closeTip(id), closeAfterMs);
    return () => clearTimeout(timer);
  }, [visible, closeAfterMs, closeTip, id]);

  if (!visible) return null;
  const button = 'flex-none rounded-pill px-3 py-1 type-callout-emphasized';
  return (
    <aside
      data-tip={id}
      role="status"
      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[14px] px-4 py-2.5 text-start ${
        className ? `animate-zoom bg-page shadow-glass ring-1 ring-white/10 ${className}` : 'mb-4 bg-quinary ring-1 ring-key/40'
      }`}
    >
      <div className="min-w-0 flex-1 basis-[180px]">
        {title && <p className="type-body-emphasized">{title}</p>}
        <p className="type-callout text-secondary">{text}</p>
      </div>
      <div className="ms-auto flex gap-1.5">
        {action && (
          <button
            type="button"
            className={`${button} bg-key-bg text-white`}
            onClick={(e) => {
              // This button goes with the tip: a window it opens gives the keyboard back to the one beside the tip.
              const beside = e.currentTarget.closest('aside')?.nextElementSibling;
              if (beside instanceof HTMLElement) beside.focus({ preventScroll: true });
              closeTip(id);
              action.run();
            }}
          >
            {action.label}
          </button>
        )}
        <button type="button" className={`${button} bg-quaternary text-primary hover:bg-tertiary/30`} onClick={() => closeTip(id)}>
          {t('tip.gotIt')}
        </button>
      </div>
    </aside>
  );
}

const LYRICS_TEXT = {
  lyrics_translate: 'tip.lyrics.translate',
  lyrics_reading: 'tip.lyrics.reading',
  lyrics_furigana: 'tip.lyrics.furigana',
} as const;

/**
 * The lyrics buttons' tips, one a visit: translate, pronunciation, kanji
 * readings, then a word on AI for someone who finished the guide without one.
 * [id] is the one showing, for the button it is about.
 */
export function useLyricsTip({ furigana, full }: { furigana: boolean; full: boolean }): { id: TipId | null; tip: ReactNode } {
  const t = useT();
  const closed = useGuide((s) => s.closedTips);
  const aiSkipped = useGuide((s) => s.aiSkipped);
  const aiOn = useGriffinTranslationSettings((s) => s.claudeEnabled);
  const setChooser = useGuide((s) => s.setChooser);
  // The first one due keeps this visit, even once it is put away.
  const visit = useRef<TipId | null>(null);
  const [, redraw] = useState(0);
  const due = (['lyrics_translate', 'lyrics_reading'] as const).find((id) => !closed.includes(id));
  const next: TipId | null =
    due ??
    (furigana && !closed.includes('lyrics_furigana') ? 'lyrics_furigana' : aiSkipped && !aiOn && !closed.includes('lyrics_ai') ? 'lyrics_ai' : null);
  useEffect(() => {
    if (visit.current || !next) return;
    visit.current = next;
    redraw((n) => n + 1);
  }, [next]);

  const id = visit.current;
  const fullScreen = useUi((s) => s.fullScreen);
  const busy = useOtherWindowOpen();
  const guiding = useGuide((s) => s.phase !== 'closed');
  const showing = useTips((s) => s.active === id) && id !== null && !closed.includes(id) && full === fullScreen && !busy && !guiding;
  if (!id) return { id: null, tip: null };
  const place = 'absolute bottom-full left-1/2 z-10 mb-2 w-[260px] -translate-x-1/2';
  return {
    id: showing ? id : null,
    tip:
      id === 'lyrics_ai' ? (
        <Tip
          id={id}
          inFullScreen={full}
          className={place}
          title={t('tip.lyrics.aiTitle')}
          text={t('tip.lyrics.ai')}
          action={{ label: t('guide.ai.askChoose'), run: () => setChooser(true) }}
        />
      ) : (
        <Tip
          id={id}
          inFullScreen={full}
          className={place}
          text={t(LYRICS_TEXT[id as keyof typeof LYRICS_TEXT])}
          closeAfterMs={LYRICS_TIP_MS}
        />
      ),
  };
}
