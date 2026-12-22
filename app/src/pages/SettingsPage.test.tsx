// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockOpenExternal, mockDesktop } = vi.hoisted(() => {
  const openExternal = vi.fn();
  const desktop = {
    platform: 'win32',
    openExternal: (...args: unknown[]) => openExternal(...args),
    updates: {
      onChange: () => () => {},
      snapshot: async () => ({ currentVersion: '3.0.0-beta.3' }),
    },
  };
  return { mockOpenExternal: openExternal, mockDesktop: desktop };
});

vi.mock('@/desktop', () => ({
  desktop: mockDesktop,
}));

vi.mock('@/addons/store', () => ({
  ensureAddonsLoaded: vi.fn().mockResolvedValue(undefined),
  useAddons: (selector: (s: { sources: unknown[]; loaded: boolean }) => unknown) =>
    selector({ sources: [], loaded: true }),
}));

vi.mock('@/party/useParty', () => ({
  useParty: () => ({ code: null }),
}));

import { resetSoftwareUpdateForTests } from '@/shell/softwareUpdate';
import SettingsPage from './SettingsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  mockOpenExternal.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetSoftwareUpdateForTests();
  vi.restoreAllMocks();
});

describe('SettingsPage colophon', () => {
  it('renders Griffin Desktop footer links, GPLv3 attribution, and hides them during search', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <SettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const footer = host.querySelector('footer');
    expect(footer).not.toBeNull();
    expect(footer!.textContent).toContain('Griffin Desktop');
    expect(footer!.textContent).not.toMatch(/Griffin Desktop\s+v?\d/);
    expect(footer!.textContent).toContain('GitHub');
    expect(footer!.textContent).toContain('Android');
    expect(footer!.textContent).toContain('원본 프로젝트 (BitChord-PC)');
    expect(footer!.textContent).toContain('라이선스 (GPLv3)');
    expect(footer!.textContent).toContain('BitChord-PC 기반 한국어 비공식 포크');
    expect(footer!.textContent).toContain('GPLv3');

    const githubLink = Array.from(footer!.querySelectorAll('a')).find((a) => a.textContent === 'GitHub')!;
    act(() => githubLink.click());
    expect(mockOpenExternal).toHaveBeenCalledWith('https://github.com/Daechil/Griffin-Desktop');

    const upstreamLink = Array.from(footer!.querySelectorAll('a')).find((a) => a.textContent === '원본 프로젝트 (BitChord-PC)')!;
    act(() => upstreamLink.click());
    expect(mockOpenExternal).toHaveBeenCalledWith('https://github.com/TeamBitChord/BitChord-PC');

    const input = host.querySelector('input[aria-label="설정 검색"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'downloads');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('footer')).toBeNull();
  });
});

describe('SettingsPage version', () => {
  it('shows the installed app version from the updates snapshot', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <SettingsPage />
        </MemoryRouter>,
      );
    });
    expect(host.querySelector('footer')!.textContent).toContain('버전 3.0.0-beta.3');
  });
});
