// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_SEARCH_EXTRA, TERMS } from '@bitchord/shared/griffin/terminology';

// The desktop app, whose settings have every row.
vi.mock('@/config', async (original) => {
  const { config } = await original<typeof import('@/config')>();
  return { config: { ...config, desktop: true } };
});
vi.mock('@/addons/store', () => ({
  ensureAddonsLoaded: vi.fn().mockResolvedValue(undefined),
  useAddons: (selector: (s: { sources: unknown[]; loaded: boolean }) => unknown) => selector({ sources: [], loaded: true }),
}));
vi.mock('@/party/useParty', () => ({ useParty: () => ({ code: null }) }));

import SettingsPage from './SettingsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root.render(
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function search(word: string): string[] {
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, word);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return [...host.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
}

describe('settings search', () => {
  // The new word and the one it replaced: someone who learnt the old name still finds the setting.
  const words = [...new Set([...TERMS.flatMap((term) => term.settingsSearch.ko), ...SETTINGS_SEARCH_EXTRA])];

  it.each(words)('finds a setting for “%s”', (word) => {
    expect(search(word)).not.toEqual([]);
  });

  it.each([
    ['애드온', '/settings/addons'],
    ['음원 소스', '/settings/addons'],
    ['방 코드', '/settings/listen-together'],
    ['대기열', '/settings/playback'],
    ['Claude', '/settings/appearance'],
    ['gemini', '/settings/appearance'],
    ['제공처', '/settings/appearance'],
    ['무료 티어', '/settings/appearance'],
    ['단축키', '/settings/desktop'],
    ...['도움말', '안내', '가이드', '튜토리얼', '처음', '단축키', 'help', 'guide', 'tips', 'tutorial', 'shortcut'].map((word) => [
      word,
      '/settings/help',
    ]),
    ['최근 재생', '/settings/account'],
  ])('“%s” leads to %s', (word, to) => {
    expect(search(word)).toContain(to);
  });

  it('still says so when nothing matches', () => {
    expect(search('없는설정이름')).toEqual([]);
  });
});
