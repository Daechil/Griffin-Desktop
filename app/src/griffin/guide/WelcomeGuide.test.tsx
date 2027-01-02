// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DualAiStatus } from '@/griffin/lyrics/types';

const h = vi.hoisted(() => ({
  keys: { claude: false, gemini: false } as Record<'claude' | 'gemini', boolean>,
  failSave: false,
  signedIn: false,
  spotify: false,
  openExternal: vi.fn(),
  setApiKey: vi.fn(),
  setMonthlyLimit: vi.fn(),
  togglePlay: vi.fn(),
}));

vi.mock('@/config', async (original) => {
  const { config } = await original<typeof import('@/config')>();
  return { config: { ...config, desktop: true } };
});
vi.mock('@/desktop', () => {
  const status = (id: 'claude' | 'gemini') => ({
    hasKey: h.keys[id],
    keyRejected: false,
    modelGone: false,
    persistError: null,
    keyTail: null,
  });
  return {
    desktop: {
      openExternal: h.openExternal,
      griffinClaude: {
        getDualStatus: async (): Promise<DualAiStatus> => ({ claude: status('claude'), gemini: status('gemini') }),
        setActiveConfig: async () => null,
        setApiKey: (key: string, provider: 'claude' | 'gemini' = 'claude') => {
          h.setApiKey(key, provider);
          if (h.failSave) return Promise.resolve({ ok: false, error: 'storage_unavailable', status: status(provider) });
          h.keys[provider] = true;
          return Promise.resolve({ ok: true, status: status(provider) });
        },
        clearApiKey: async (provider: 'claude' | 'gemini' = 'claude') => {
          h.keys[provider] = false;
          return status(provider);
        },
        setGeminiFreeTier: async () => null,
        getUsage: async () => ({ monthlyLimitUsd: 5 }),
        setMonthlyLimit: async (usd: number) => {
          h.setMonthlyLimit(usd);
          return { monthlyLimitUsd: usd };
        },
      },
    },
    desktopSettingsKey: ['desktop', 'settings'],
  };
});
vi.mock('@/extension/useYtAuth', () => ({
  useYtAuth: () => ({ state: 'ready', unreadable: false, auth: { signedIn: h.signedIn, active: h.signedIn ? { name: 'A' } : null } }),
}));
vi.mock('@/extension/useSpotifyAuth', () => ({ useSpotifySignedIn: () => h.spotify }));
vi.mock('@/shell/AccountButton', () => ({ AccountButton: () => <button>Google로 계속하기</button> }));
vi.mock('@/state/player', () => ({ usePlayer: { getState: () => ({ togglePlay: h.togglePlay, volume: 1 }) } }));

import { Dialog } from '@/components/Dialog';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { setLocale } from '@/i18n';
import { useToast } from '@/state/toast';
import { useUpdateDialog } from '@/shell/softwareUpdate';
import { useKeyboardShortcuts } from '@/shell/useKeyboardShortcuts';
import { GUIDE_KEY } from './firstRun';
import { GuideHost } from './GuideHost';
import { adoptFirstRun, resetGuideForTests, useGuide } from './guideStore';
import { resetTipsForTests, useLyricsTip } from './tips';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Made up, the right shape only.
const CLAUDE = `sk-ant-${'x'.repeat(40)}`;
const GEMINI = `AQ.${'y'.repeat(40)}`;

let host: HTMLDivElement;
let root: Root;
let path = '';
let go: ReturnType<typeof useNavigate>;

function Shell({ extra }: { extra?: React.ReactNode }) {
  useKeyboardShortcuts();
  go = useNavigate();
  path = useLocation().pathname;
  return (
    <>
      <GuideHost />
      {extra}
    </>
  );
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

async function start(record: object | null = { state: 'pending', closedTips: [], aiAsked: false, aiSkipped: false }, extra?: React.ReactNode, strict = false) {
  if (record) localStorage.setItem(GUIDE_KEY, JSON.stringify(record));
  resetGuideForTests();
  const app = (
    <MemoryRouter initialEntries={['/home']}>
      <Shell extra={extra} />
    </MemoryRouter>
  );
  act(() => root.render(strict ? <StrictMode>{app}</StrictMode> : app));
  act(() => adoptFirstRun());
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  setLocale('ko');
  Object.assign(h, { keys: { claude: false, gemini: false }, failSave: false, signedIn: false, spotify: false });
  for (const mock of [h.openExternal, h.setApiKey, h.setMonthlyLimit, h.togglePlay]) mock.mockClear();
  useGriffinTranslationSettings.getState().reset();
  useUpdateDialog.setState({ open: false });
  useToast.getState().dismiss();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useToast.getState().dismiss();
});

const guide = () => document.querySelector<HTMLElement>('[data-guide]');
const title = () => guide()?.querySelector('h2')?.textContent;
const buttons = (within: ParentNode = document) => [...within.querySelectorAll('button')];
const button = (label: string, within: ParentNode = document) =>
  buttons(within).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);
const click = async (label: string, within?: ParentNode) => {
  const target = button(label, within);
  if (!target) throw new Error(`no button “${label}” among ${buttons(within).map((b) => b.textContent).join(' | ')}`);
  act(() => target.click());
  await settle();
};
const key = async (name: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  act(() => void (document.activeElement ?? document.body).dispatchEvent(event));
  await settle();
  return event;
};
const type = (value: string) => {
  const input = document.querySelector<HTMLInputElement>('input[type=password]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const toPage = async (n: number) => {
  act(() => useGuide.setState({ page: n - 1 }));
  await settle();
};
const question = () => document.querySelector('[role=alertdialog]');
const card = (name: 'claude' | 'gemini') => document.querySelector<HTMLElement>(`[data-ai-card=${name}]`)!;
const openCard = async (name: 'claude' | 'gemini') => {
  act(() => card(name).querySelector('button')!.click());
  await settle();
};
const settings = () => useGriffinTranslationSettings.getState();

describe('a guide window closed from the keyboard', () => {
  const over = { state: 'done', closedTips: [], aiAsked: false, aiSkipped: false };
  const opener = (run: () => void) => <button onClick={run}>여는 버튼</button>;

  it.each<[string, string, () => void]>([
    ['the key guide', '[data-key-guide]', () => useGuide.getState().openKeyGuide('claude')],
    ['the choice of AI', '[data-ai-chooser]', () => useGuide.getState().setChooser(true)],
  ])('puts the keyboard back on the button that opened %s', async (_, shown, open) => {
    await start(over, opener(open));
    button('여는 버튼')!.focus();
    await click('여는 버튼');
    expect(document.querySelector(shown)!.contains(document.activeElement)).toBe(true);
    await key('Escape');
    expect(document.querySelector(shown)).toBeNull();
    expect(document.activeElement).toBe(button('여는 버튼'));
  });

  // As `pnpm dev` draws the app: each effect is taken down once and set up again as a window opens.
  it.each<[string, string, () => void]>([
    ['the key guide', '[data-key-guide]', () => useGuide.getState().openKeyGuide('claude')],
    ['the choice of AI', '[data-ai-chooser]', () => useGuide.getState().setChooser(true)],
  ])('keeps the keyboard in %s under StrictMode, and gives it back once closed', async (_, shown, open) => {
    await start(over, opener(open), true);
    button('여는 버튼')!.focus();
    await click('여는 버튼');
    expect(document.querySelector(shown)!.contains(document.activeElement)).toBe(true);
    await key('Escape');
    expect(document.activeElement).toBe(button('여는 버튼'));
  });

  // As LyricsPanel has it: the tip sits among the lyrics buttons, and goes as its own button is pressed.
  function LyricsButtons() {
    const { tip } = useLyricsTip({ furigana: false, full: false });
    return (
      <div>
        {tip}
        <button>발음</button>
        <button>번역</button>
      </div>
    );
  }
  it.each([
    ['Escape', false],
    ['Escape', true],
    ['닫기', false],
    ['닫기', true],
  ])('leaves it on the lyrics buttons once the tip that opened the choice of AI is gone (%s, StrictMode %s)', async (how, strict) => {
    resetTipsForTests();
    await start({ ...over, closedTips: ['lyrics_translate', 'lyrics_reading'], aiSkipped: true }, <LyricsButtons />, strict);
    button('AI 고르기')!.focus();
    await click('AI 고르기');
    expect(button('AI 고르기')).toBeUndefined();
    const chooser = document.querySelector<HTMLElement>('[data-ai-chooser]')!;
    expect(chooser.contains(document.activeElement)).toBe(true);
    if (how === 'Escape') await key('Escape');
    else await click('닫기', chooser);
    expect(document.querySelector('[data-ai-chooser]')).toBeNull();
    expect(document.activeElement).toBe(button('발음'));
  });

  it('puts it back inside the guide the key guide was opened from', async () => {
    await start();
    await toPage(3);
    await openCard('claude');
    button('키 만드는 법')!.focus();
    await click('키 만드는 법');
    expect(document.activeElement?.textContent).toBe('닫기');
    await key('Escape');
    expect(title()).toBe('더 자연스러운 번역 (AI, 선택)');
    expect(document.activeElement).toBe(button('키 만드는 법'));
  });
});

describe('the first-run guide', () => {
  it('opens by itself the first time, and never for someone already using the app', async () => {
    await start();
    expect(title()).toBe('Griffin에 오신 걸 환영해요');
    act(() => root.unmount());
    root = createRoot(host);
    await start({ state: 'done', closedTips: [], aiAsked: false, aiSkipped: false });
    expect(guide()).toBeNull();
  });

  it('goes through its eight pages in order', async () => {
    h.keys.gemini = true;
    await start();
    const seen: (string | null | undefined)[] = [];
    for (let i = 1; i <= 8; i++) {
      seen.push(title());
      expect(guide()!.textContent).toContain(`${i} / 8`);
      expect(!!button('이전', guide()!)).toBe(i > 1);
      expect(!!button('건너뛰기', guide()!)).toBe(i < 8);
      if (i < 8) await click('다음');
    }
    expect(seen).toEqual([
      'Griffin에 오신 걸 환영해요',
      '가사를 우리말로',
      '더 자연스러운 번역 (AI, 선택)',
      '더 좋은 음질로 듣기',
      '쓰던 음악 그대로',
      '같이 듣고, 이어서 듣기',
      '키보드와 트레이',
      '준비 끝',
    ]);
    await click('이전');
    expect(title()).toBe('키보드와 트레이');
    await click('다음');
    await click('시작하기');
    expect(guide()).toBeNull();
    expect(JSON.parse(localStorage.getItem(GUIDE_KEY)!).state).toBe('done');
  });

  it('closes at once on Skip, saying where it went and asking nothing', async () => {
    await start();
    await click('건너뛰기');
    expect(guide()).toBeNull();
    expect(question()).toBeNull();
    expect(useToast.getState().current?.message).toBe('설정 › 도움말과 안내에서 다시 볼 수 있어요');
    expect(JSON.parse(localStorage.getItem(GUIDE_KEY)!)).toMatchObject({ state: 'done', aiSkipped: true });
  });

  it('treats Esc as Skip, but only closes the window on top', async () => {
    await start();
    await toPage(3);
    await click('다음');
    expect(question()?.textContent).toContain('AI 없이 시작할까요?');
    await key('Escape');
    expect(question()).toBeNull();
    expect(title()).toBe('더 자연스러운 번역 (AI, 선택)');
    await key('Escape');
    expect(guide()).toBeNull();
    expect(JSON.parse(localStorage.getItem(GUIDE_KEY)!).state).toBe('done');
  });

  it('can be used with the keyboard alone: the main button is focused and Tab stays inside', async () => {
    await start();
    expect(document.activeElement?.textContent).toBe('다음');
    await click('다음');
    expect(document.activeElement?.textContent).toBe('다음');
    const inside = buttons(guide()!);
    inside.at(-1)!.focus();
    expect((await key('Tab')).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(inside[0]);
    await key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(inside.at(-1));
  });

  it('rests the player’s shortcuts while it is up', async () => {
    await start();
    expect((await key(' ')).defaultPrevented).toBe(false);
    expect(h.togglePlay).not.toHaveBeenCalled();
    await click('건너뛰기');
    await key(' ');
    expect(h.togglePlay).toHaveBeenCalledOnce();
  });

  it('waits for a window that was there first', async () => {
    useUpdateDialog.setState({ open: true });
    await start();
    expect(guide()).toBeNull();
    act(() => useUpdateDialog.setState({ open: false }));
    await settle();
    expect(guide()).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await start(undefined, <Dialog title="먼저" actions={null} onClose={() => {}} />);
    expect(guide()).toBeNull();
  });

  it('steps aside for “바로 가기” and comes back to the same page', async () => {
    await start();
    await toPage(4);
    await click('바로 가기');
    expect(path).toBe('/settings/addons');
    expect(guide()).toBeNull();
    expect(JSON.parse(localStorage.getItem(GUIDE_KEY)!).state).toBe('pending');
    act(() => void go(-1));
    await settle();
    expect(path).toBe('/home');
    expect(title()).toBe('더 좋은 음질로 듣기');
  });

  it('can be called back from anywhere', async () => {
    await start();
    await toPage(5);
    await click('바로 가기');
    act(() => void go('/settings/addons'));
    await settle();
    expect(guide()).toBeNull();
    await click('안내 이어 보기');
    expect(title()).toBe('쓰던 음악 그대로');
  });

  it.each([
    [1, null],
    [2, null],
    [3, null],
    [4, '/settings/addons'],
    [5, '/spotify'],
    [6, '/settings/listen-together'],
    [7, '/settings/desktop'],
    [8, null],
  ])('page %i leads to %s', async (page, to) => {
    await start();
    await toPage(page);
    expect(!!button('바로 가기')).toBe(to !== null);
    if (!to) return;
    await click('바로 가기');
    expect(path).toBe(to);
  });

  it('offers the sign-in on the first page until signed in', async () => {
    await start();
    expect(button('Google로 계속하기')).toBeTruthy();
    act(() => root.unmount());
    root = createRoot(host);
    h.signedIn = true;
    await start();
    expect(button('Google로 계속하기')).toBeUndefined();
    expect(guide()!.textContent).toContain('로그인되어 있어요');
  });

  it('lets the made-up line be tried out', async () => {
    await start();
    await toPage(2);
    const sample = () => guide()!.querySelector('[data-sample]')!;
    await click('원문');
    expect(sample().textContent).toBe('星空の下で歌おう');
    await click('번역');
    expect(sample().textContent).toContain('별빛 아래에서 노래하자');
    await click('발음');
    expect(sample().textContent).toContain('호시조라노 시타데 우타오오');
    expect(sample().textContent).not.toContain('별빛');
    await click('한자 읽는 법');
    expect([...sample().querySelectorAll('rt')].map((rt) => rt.textContent)).toEqual(['ほし', 'ぞら', 'した', 'うた']);
    expect(button('한자 읽는 법')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the eight shortcuts', async () => {
    await start();
    await toPage(7);
    expect(guide()!.querySelectorAll('[data-shortcut]')).toHaveLength(8);
  });

  it('ends on what is on, each leading to its setting', async () => {
    h.signedIn = true;
    await start();
    await toPage(8);
    const rows = [...guide()!.querySelectorAll('[data-check]')];
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.getAttribute('data-check'))).toEqual(['youtube', 'syllables', 'ai', 'lossless', 'spotify']);
    expect(rows[0]!.getAttribute('data-done')).toBe('true');
    expect(rows[4]!.getAttribute('data-done')).toBe('false');
    act(() => rows[4]!.querySelector('button')!.click());
    await settle();
    expect(path).toBe('/spotify');
  });
});

describe('choosing an AI', () => {
  beforeEach(async () => {
    await start();
    await toPage(3);
  });

  it('asks once before going on without one, and changes no setting', async () => {
    const before = JSON.stringify(settings());
    await click('나중에 할게요');
    expect(question()?.textContent).toContain('번역과 발음은 무료로 바로 돼요');
    expect(question()?.textContent).toContain('설정 › 화면과 모양 › 가사와 AI 번역');
    await click('AI 고르기');
    expect(title()).toBe('더 자연스러운 번역 (AI, 선택)');
    await click('다음');
    expect(question()).toBeNull();
    expect(title()).toBe('더 좋은 음질로 듣기');
    expect(JSON.stringify(settings())).toBe(before);
    expect(h.setApiKey).not.toHaveBeenCalled();
  });

  it('goes on from the question for free', async () => {
    await click('다음');
    await click('무료로 시작하기');
    expect(title()).toBe('더 좋은 음질로 듣기');
  });

  it('opens one card at a time, and that alone changes nothing', async () => {
    const before = JSON.stringify(settings());
    expect(document.querySelector('input[type=password]')).toBeNull();
    await openCard('gemini');
    expect(card('gemini').querySelectorAll('input[type=radio]')).toHaveLength(2);
    type('abc');
    await openCard('claude');
    expect(card('gemini').querySelector('input')).toBeNull();
    expect(card('claude').querySelectorAll('input[type=radio]')).toHaveLength(0);
    expect(document.querySelector<HTMLInputElement>('input[type=password]')!.value).toBe('');
    expect(JSON.stringify(settings())).toBe(before);
  });

  it('explains a Gemini key in three steps', async () => {
    await openCard('gemini');
    await click('키 만드는 법');
    const window = document.querySelector('[data-key-guide=gemini]')!;
    expect(window.textContent).toContain('3단계로 Gemini 키 만들기');
    expect(window.querySelectorAll('ol > li')).toHaveLength(3);
    await click('Google AI Studio 열기');
    expect(h.openExternal).toHaveBeenCalledWith('https://aistudio.google.com/apikey');
    await key('Escape');
    expect(document.querySelector('[data-key-guide]')).toBeNull();
    expect(guide()).not.toBeNull();
  });

  it('explains a Claude key in five', async () => {
    await openCard('claude');
    await click('키 만드는 법');
    const window = document.querySelector('[data-key-guide=claude]')!;
    expect(window.textContent).toContain('5단계로 Claude 키 만들기');
    expect(window.querySelectorAll('ol > li')).toHaveLength(5);
    await click('충전 페이지 열기');
    await click('키 발급 페이지 열기');
    expect(h.openExternal.mock.calls.flat()).toEqual([
      'https://platform.claude.com/settings/billing',
      'https://platform.claude.com/settings/keys',
    ]);
  });

  it('saves a key, turns AI on and forgets what was typed', async () => {
    await openCard('gemini');
    act(() => card('gemini').querySelectorAll<HTMLInputElement>('input[type=radio]')[1]!.click());
    type(GEMINI);
    await click('저장하고 켜기');
    expect(h.setApiKey).toHaveBeenCalledExactlyOnceWith(GEMINI, 'gemini');
    expect(card('gemini').textContent).toContain('Gemini 키가 등록됐어요. AI 번역을 켰어요');
    expect(settings()).toMatchObject({ aiProvider: 'gemini', claudeEnabled: true, geminiFreeTier: false });
    expect(document.body.innerHTML).not.toContain(GEMINI);
    expect([...document.querySelectorAll('input')].map((i) => i.value)).not.toContain(GEMINI);
    // Paid: its monthly limit is offered here too.
    expect(card('gemini').textContent).toContain('월 한도');
    await click('다음');
    expect(question()).toBeNull();
    expect(title()).toBe('더 좋은 음질로 듣기');
  });

  it('submits with Enter', async () => {
    await openCard('claude');
    type(CLAUDE);
    act(() => document.querySelector('input[type=password]')!.closest('form')!.requestSubmit());
    await settle();
    expect(h.setApiKey).toHaveBeenCalledExactlyOnceWith(CLAUDE, 'claude');
  });

  it('notices the other AI’s key and moves it over, still unsaved', async () => {
    await openCard('gemini');
    type(CLAUDE);
    await click('저장하고 켜기');
    expect(h.setApiKey).not.toHaveBeenCalled();
    expect(card('gemini').textContent).toContain('Claude 키처럼 보여요');
    await click('Claude로 바꾸기');
    expect(h.setApiKey).not.toHaveBeenCalled();
    expect(settings().aiProvider).toBe('claude');
    expect(card('claude').querySelector<HTMLInputElement>('input[type=password]')!.value).toBe(CLAUDE);
    await click('저장하고 켜기');
    expect(h.setApiKey).toHaveBeenCalledExactlyOnceWith(CLAUDE, 'claude');
  });

  it('says what a wrong key should look like', async () => {
    await openCard('claude');
    type('hello');
    await click('저장하고 켜기');
    expect(card('claude').querySelector('[role=alert]')?.textContent).toContain('sk-ant-');
    expect(h.setApiKey).not.toHaveBeenCalled();
  });

  it('says so when the key could not be kept, and lets the guide go on', async () => {
    h.failSave = true;
    await openCard('claude');
    type(CLAUDE);
    await click('저장하고 켜기');
    expect(card('claude').textContent).toContain('키를 저장하지 못했어요');
    expect(settings().claudeEnabled).toBe(false);
    await click('다음');
    await click('무료로 시작하기');
    expect(title()).toBe('더 좋은 음질로 듣기');
  });
});

describe('with keys already saved', () => {
  it('marks the one in use and switches to the other', async () => {
    h.keys = { claude: true, gemini: true };
    settings().setClaudeEnabled(true);
    await start();
    await toPage(3);
    expect(card('claude').textContent).toContain('사용 중');
    await openCard('gemini');
    expect(card('gemini').textContent).toContain('키가 등록되어 있어요');
    await click('이 AI 쓰기');
    expect(settings()).toMatchObject({ aiProvider: 'gemini', claudeEnabled: true });
    expect(card('gemini').textContent).toContain('사용 중');
  });

  it('turns AI back on, and off again with the key it used', async () => {
    h.keys.claude = true;
    await start();
    await toPage(3);
    await click('AI 번역 켜기');
    expect(settings().claudeEnabled).toBe(true);
    await click('삭제');
    expect(settings().claudeEnabled).toBe(false);
    expect(document.querySelector('input[type=password]')).not.toBeNull();
  });
});

describe('in English', () => {
  it('has every page', async () => {
    h.keys.claude = true;
    h.signedIn = true;
    setLocale('en');
    await start();
    for (let i = 1; i < 8; i++) {
      expect(guide()!.textContent).not.toMatch(/[가-힣]{2,}/);
      await click('Next');
    }
    expect(title()).toBe("You're all set");
    await click('Get started');
    expect(guide()).toBeNull();
  });
});
