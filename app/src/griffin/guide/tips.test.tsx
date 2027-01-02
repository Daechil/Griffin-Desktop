// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '@/components/Dialog';
import { useUpdateDialog } from '@/shell/softwareUpdate';
import { useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { useUi } from '@/state/ui';
import { GUIDE_KEY, TIP_IDS, type TipId } from './firstRun';
import { adoptFirstRun, resetGuideForTests, useGuide } from './guideStore';
import { useAiKeys } from './aiKeys';
import { resetTipsForTests, showTipsAgain, Tip, useLyricsTip } from './tips';

const keys = vi.hoisted(() => ({ status: async (): Promise<unknown> => null }));
vi.mock('@/desktop', async (original) => ({
  ...(await original<typeof import('@/desktop')>()),
  desktop: { griffinClaude: { getDualStatus: () => keys.status() } },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

/** A listener whose guide is over, with [closed] tips already put away. */
function listener(closed: readonly TipId[] = [], aiSkipped = false) {
  localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'done', closedTips: closed, aiAsked: false, aiSkipped }));
  resetGuideForTests();
  resetTipsForTests();
}
const closedTips = () => JSON.parse(localStorage.getItem(GUIDE_KEY)!).closedTips;
const render = (node: ReactNode) => act(() => root.render(node));
const shown = () => [...document.querySelectorAll('[data-tip]')].map((el) => el.getAttribute('data-tip'));
const gotIt = () => act(() => [...document.querySelectorAll<HTMLButtonElement>('[data-tip] button')].find((b) => b.textContent === '알겠어요')!.click());
const tips = (...ids: TipId[]) => ids.map((id) => <Tip key={id} id={id} text={id} />);

beforeEach(() => {
  localStorage.clear();
  keys.status = async () => {
    const { claude, gemini } = useAiKeys.getState();
    return { claude: { hasKey: claude }, gemini: { hasKey: gemini } };
  };
  listener();
  useUpdateDialog.setState({ open: false });
  useGriffinLossless.setState({ snapshot: null });
  useUi.setState({ modalDepth: 0, fullScreen: false });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('one-time tips', () => {
  it('shows a tip until it is put away, and never again after', () => {
    render(tips('sources'));
    expect(shown()).toEqual(['sources']);
    gotIt();
    expect(shown()).toEqual([]);
    expect(closedTips()).toEqual(['sources']);
    render(null);
    render(tips('sources'));
    expect(shown()).toEqual([]);
  });

  it('comes back next time when the screen was left without answering it', () => {
    render(tips('sources'));
    render(null);
    expect(closedTips()).toEqual([]);
    render(tips('sources'));
    expect(shown()).toEqual(['sources']);
  });

  it('shows one at a time, keeping the one already there', () => {
    render(tips('sources', 'connect'));
    expect(shown()).toEqual(['sources']);
    // A more important one arriving doesn't push it out.
    render(tips('sources', 'connect', 'lyrics_translate'));
    expect(shown()).toEqual(['sources']);
  });

  it('shows two new ones a session at most', () => {
    for (const id of ['sources', 'connect'] as const) {
      render(tips(id));
      expect(shown()).toEqual([id]);
      gotIt();
    }
    render(tips('up_next'));
    expect(shown()).toEqual([]);
    resetTipsForTests(); // the next launch
    render(null);
    render(tips('up_next'));
    expect(shown()).toEqual(['up_next']);
  });

  it('counts a tip once, however often its screen is opened', () => {
    for (let i = 0; i < 3; i++) {
      render(tips('sources'));
      render(null);
    }
    render(tips('connect'));
    expect(shown()).toEqual(['connect']);
  });

  it.each<[string, () => void, () => void]>([
    ['the update window', () => useUpdateDialog.setState({ open: true }), () => useUpdateDialog.setState({ open: false })],
    [
      'lossless verification',
      () => useGriffinLossless.setState({ snapshot: { pending: {} } as never }),
      () => useGriffinLossless.setState({ snapshot: null }),
    ],
    ['a settings window', () => useUi.getState().pushModalDepth(), () => useUi.getState().popModalDepth()],
    ['the first-run guide', () => useGuide.setState({ phase: 'open' }), () => useGuide.setState({ phase: 'closed' })],
    ['a guide left for a moment', () => useGuide.setState({ phase: 'away' }), () => useGuide.setState({ phase: 'closed' })],
  ])('gives way to %s, and is not counted as seen', (_, open, close) => {
    act(open);
    render(tips('sources'));
    expect(shown()).toEqual([]);
    act(close);
    expect(shown()).toEqual(['sources']);
    act(open);
    expect(shown()).toEqual([]);
    expect(closedTips()).toEqual([]);
    act(close);
    expect(shown()).toEqual(['sources']);
  });

  it('gives way to a question, such as AutoMix’s', () => {
    const question = <Dialog key="question" title="AutoMix" actions={null} onClose={() => {}} />;
    render(tips('up_next'));
    render([...tips('up_next'), question]);
    expect(shown()).toEqual([]);
    render(tips('up_next'));
    expect(shown()).toEqual(['up_next']);
    expect(closedTips()).toEqual([]);
  });

  it('waits under the full-screen player unless it belongs there', () => {
    act(() => useUi.setState({ fullScreen: true }));
    render(tips('sources'));
    expect(shown()).toEqual([]);
    render([...tips('sources'), <Tip key="fs" id="full_screen" text="x" inFullScreen />]);
    expect(shown()).toEqual(['full_screen']);
  });

  it('never shows itself to someone who used the app before', () => {
    localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'done', closedTips: TIP_IDS, aiAsked: false, aiSkipped: false }));
    resetGuideForTests();
    for (const id of TIP_IDS) {
      render(<Tip id={id} text={id} inFullScreen />);
      expect(shown()).toEqual([]);
    }
    // Until they ask for the tips themselves.
    act(() => useGuide.getState().resetTips());
    expect(shown()).toEqual(['connect']);
  });

  it('shows nothing before the first-run decision is in', () => {
    localStorage.removeItem(GUIDE_KEY);
    resetGuideForTests();
    render(tips('sources'));
    expect(shown()).toEqual([]);
    localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'pending', closedTips: [], aiAsked: false, aiSkipped: false }));
    act(() => adoptFirstRun());
    expect(shown()).toEqual([]); // the guide itself is next
  });
});

describe('the lyrics buttons’ tips', () => {
  function Lyrics({ furigana = false }: { furigana?: boolean }) {
    const { id, tip } = useLyricsTip({ furigana, full: false });
    return <div data-on={id ?? ''}>{tip}</div>;
  }
  const marked = () => host.querySelector('[data-on]')!.getAttribute('data-on');
  const reopen = (node: ReactNode) => {
    render(null);
    render(node);
  };

  it('go by themselves after six seconds, counting as seen', () => {
    vi.useFakeTimers();
    render(<Lyrics />);
    expect(shown()).toEqual(['lyrics_translate']);
    expect(marked()).toBe('lyrics_translate');
    expect(document.querySelector('[data-tip]')!.textContent).toContain('누르면 번역 · 오른쪽 클릭하면 다시 번역해요');
    act(() => void vi.advanceTimersByTime(5900));
    expect(closedTips()).toEqual([]);
    act(() => void vi.advanceTimersByTime(200));
    expect(closedTips()).toEqual(['lyrics_translate']);
    expect(marked()).toBe('');
  });

  it('come one a visit: translate, pronunciation, then kanji readings where there are any', () => {
    render(<Lyrics furigana />);
    gotIt();
    expect(shown()).toEqual([]);
    reopen(<Lyrics furigana />);
    expect(shown()).toEqual(['lyrics_reading']);
    gotIt();
    resetTipsForTests();
    reopen(<Lyrics />);
    expect(shown()).toEqual([]);
    reopen(<Lyrics furigana />);
    expect(shown()).toEqual(['lyrics_furigana']);
  });

  it('offer an AI, after the others, to someone who finished the guide without one', () => {
    listener(['lyrics_translate', 'lyrics_reading'], true);
    render(<Lyrics />);
    expect(shown()).toEqual(['lyrics_ai']);
    act(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'AI 고르기')!.click());
    expect(useGuide.getState().chooser).toBe(true);
    expect(closedTips()).toContain('lyrics_ai');
    listener(['lyrics_translate', 'lyrics_reading'], false);
    reopen(<Lyrics />);
    expect(shown()).toEqual([]);
  });

  it.each<[string, () => void, () => void]>([
    ['the update window', () => useUpdateDialog.setState({ open: true }), () => useUpdateDialog.setState({ open: false })],
    ['a settings window', () => useUi.getState().pushModalDepth(), () => useUi.getState().popModalDepth()],
    ['the first-run guide', () => useGuide.setState({ phase: 'open' }), () => useGuide.setState({ phase: 'closed' })],
  ])('leave their button unmarked while %s hides them', (_, open, close) => {
    render(<Lyrics />);
    expect(marked()).toBe('lyrics_translate');
    act(open);
    expect(shown()).toEqual([]);
    expect(marked()).toBe('');
    act(close);
    expect(shown()).toEqual(['lyrics_translate']);
    expect(marked()).toBe('lyrics_translate');
  });

  it.each([
    ['offer an AI again', 'without any key', { claude: false, gemini: false }, ['lyrics_ai']],
    ['leave AI alone', 'with a key', { claude: false, gemini: true }, []],
  ])('%s when asked for once more %s', async (_, __, saved, expected) => {
    listener(TIP_IDS);
    useAiKeys.setState(saved);
    await act(async () => showTipsAgain());
    act(() => {
      useGuide.getState().closeTip('lyrics_translate');
      useGuide.getState().closeTip('lyrics_reading');
    });
    render(<Lyrics />);
    expect(shown()).toEqual(expected);
  });

  it('do not take a failed look at the keys for having none', async () => {
    listener(TIP_IDS);
    useAiKeys.setState({ claude: false, gemini: false });
    keys.status = async () => {
      throw new Error('no answer');
    };
    await act(async () => showTipsAgain());
    expect(useGuide.getState().aiSkipped).toBe(false);
    expect(closedTips()).toEqual([]);

    keys.status = async () => ({ claude: { hasKey: false }, gemini: { hasKey: false } });
    await act(async () => showTipsAgain());
    expect(useGuide.getState().aiSkipped).toBe(true);
  });
});
