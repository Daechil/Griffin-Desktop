// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openExternal = vi.hoisted(() => vi.fn());
vi.mock('@/config', async (original) => {
  const { config } = await original<typeof import('@/config')>();
  return { config: { ...config, desktop: true } };
});
vi.mock('@/desktop', () => ({
  desktop: {
    openExternal,
    griffinClaude: {
      getDualStatus: async () => ({ claude: { hasKey: false }, gemini: { hasKey: false } }),
      getUsage: async () => null,
      getCacheStats: async () => null,
      setActiveConfig: async () => null,
    },
  },
  desktopSettingsKey: ['desktop', 'settings'],
}));
vi.mock('@/extension/useYtAuth', () => ({ useYtAuth: () => ({ state: 'ready', auth: { signedIn: false } }) }));
vi.mock('@/extension/useSpotifyAuth', () => ({ useSpotifySignedIn: () => true }));

import { ClaudeSettingsSection } from '@/griffin/lyrics/ClaudeSettingsSection';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { pages } from '@/pageRegistry';
import { useToast } from '@/state/toast';
import { GUIDE_KEY, TIP_IDS } from './firstRun';
import { resetGuideForTests, useGuide } from './guideStore';
import HelpPage from './HelpPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let path = '';
function Path() {
  const { pathname, search } = useLocation();
  path = pathname + search;
  return null;
}

beforeEach(async () => {
  localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'done', closedTips: TIP_IDS, aiAsked: true, aiSkipped: false }));
  resetGuideForTests();
  openExternal.mockClear();
  useToast.getState().dismiss();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/settings/help']}>
        <Path />
        <HelpPage />
      </MemoryRouter>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useToast.getState().dismiss();
});

const click = (label: string, within: ParentNode = host) => {
  const target = [...within.querySelectorAll<HTMLElement>('button, summary')].find((b) => b.textContent?.includes(label));
  if (!target) throw new Error(`no “${label}”`);
  act(() => target.click());
};
const topic = (id: string) => host.querySelector<HTMLElement>(`[data-topic=${id}]`)!;

describe('help and tips', () => {
  it('has a page of its own', () => {
    expect(pages.some((page) => page.path === '/settings/help')).toBe(true);
    expect(host.querySelector('h1')?.textContent).toBe('도움말과 안내');
  });

  it('opens the guide again from the start', () => {
    useGuide.setState({ page: 5 });
    click('처음 안내 다시 보기');
    expect(useGuide.getState()).toMatchObject({ phase: 'waiting', page: 0, state: 'done' });
  });

  it('brings the tips back, and says when they will show; other warnings stay put away', () => {
    localStorage.setItem('bitchord:automix-memory-warning', 'dismissed');
    localStorage.setItem('griffin:lossless-cutoff-warning', 'dismissed');
    click('화면 안내 다시 보기');
    expect(useGuide.getState().closedTips).toEqual([]);
    expect(useToast.getState().current?.message).toBe('다음에 그 화면을 열면 안내가 다시 나와요');
    expect(localStorage.getItem('bitchord:automix-memory-warning')).toBe('dismissed');
    expect(localStorage.getItem('griffin:lossless-cutoff-warning')).toBe('dismissed');
  });

  it('opens what’s new in the browser', () => {
    click('새 기능 보기');
    expect(openExternal).toHaveBeenCalledWith('https://github.com/Daechil/Griffin-Desktop/releases');
  });

  it('unfolds the checklist here', () => {
    click('내 설정 체크리스트');
    expect(host.querySelectorAll('[data-check]')).toHaveLength(5);
    expect(host.querySelector('[data-check=spotify]')?.getAttribute('data-done')).toBe('true');
    act(() => host.querySelector<HTMLButtonElement>('[data-check=ai] button')!.click());
    expect(path).toBe('/settings/appearance?lyrics=ai');
  });

  it.each([
    ['lyrics', '/settings/appearance'],
    ['ai', '/settings/appearance?lyrics=ai'],
    ['sound', '/settings/addons'],
    ['music', '/spotify'],
    ['together', '/settings/listen-together'],
    ['keys', '/settings/desktop'],
  ])('the %s card leads to %s', (id, to) => {
    click('바로 가기', topic(id));
    expect(path).toBe(to);
  });

  it('has six cards, the keyboard one with every shortcut', () => {
    expect(host.querySelectorAll('[data-topic]')).toHaveLength(6);
    expect(topic('keys').querySelectorAll('[data-shortcut]')).toHaveLength(8);
  });

  it('explains both keys from the AI card', () => {
    click('Gemini 키 만드는 법', topic('ai'));
    expect(useGuide.getState().keyGuide).toBe('gemini');
    click('Claude 키 만드는 법', topic('ai'));
    expect(useGuide.getState().keyGuide).toBe('claude');
  });
});

describe('the AI settings', () => {
  it('have the key guide next to the key field, for the AI picked there', async () => {
    useGriffinTranslationSettings.getState().setAiProvider('gemini');
    await act(async () => root.render(<ClaudeSettingsSection />));
    click('키 만드는 법');
    expect(useGuide.getState().keyGuide).toBe('gemini');
  });
});
