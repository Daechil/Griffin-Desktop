// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateSnapshot } from '@/desktop';

const { updates, emit } = vi.hoisted(() => {
  let listener: ((snapshot: UpdateSnapshot) => void) | null = null;
  return {
    updates: {
      snapshot: vi.fn(async () => null as UpdateSnapshot | null),
      check: vi.fn(),
      download: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      install: vi.fn(async () => true),
      openRelease: vi.fn(async () => {}),
      onChange: vi.fn((callback: (snapshot: UpdateSnapshot) => void) => {
        listener = callback;
        return () => {
          listener = null;
        };
      }),
    },
    emit: (snapshot: UpdateSnapshot) => listener?.(snapshot),
  };
});

vi.mock('@/desktop', () => ({ desktop: { platform: 'win32', updates, openExternal: vi.fn() } }));

const { SoftwareUpdateHost } = await import('./UpdateDialog');
const { parseBlocks } = await import('./ReleaseNotes');
const { useGuide } = await import('@/griffin/guide/guideStore');
const { openUpdateDialog, resetSoftwareUpdateForTests } = await import('./softwareUpdate');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const snapshot = (download: UpdateSnapshot['download'] = { state: 'idle' }, version = '3.0.0'): UpdateSnapshot => ({
  currentVersion: '3.0.0-beta.1',
  installKind: 'nsis',
  download,
  available: {
    version,
    releaseUrl: `https://github.com/Daechil/Griffin-Desktop/releases/tag/v${version}`,
    notes: '## Fixes\n- **Bit-Perfect** works again\n- See https://example.com',
    asset: { name: `Griffin-${version}-windows-x64-setup.exe`, url: 'https://example.com/a.exe', size: 1, sha256: null },
  },
});

beforeEach(() => {
  resetSoftwareUpdateForTests();
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<SoftwareUpdateHost />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const dialog = () => document.querySelector('[role=alertdialog]');
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
const click = (el: Element) => act(() => (el as HTMLElement).click());
const push = (value: UpdateSnapshot) => act(() => emit(value));

describe('SoftwareUpdateHost', () => {
  it('stays hidden until a newer release is found', () => {
    expect(dialog()).toBeNull();
  });

  it('asks when an update is found, with the release notes', () => {
    push(snapshot());
    expect(dialog()?.textContent).toContain('소프트웨어 업데이트');
    expect(dialog()?.textContent).toContain('Griffin 3.0.0을(를) 다운로드할 수 있어요. 현재 버전은 3.0.0-beta.1이에요.');
    expect(dialog()?.querySelector('strong')?.textContent).toBe('Bit-Perfect');
    click(button('지금 다운로드'));
    expect(updates.download).toHaveBeenCalledOnce();
  });

  // GRIFFIN: whichever of the two came first stays; the other waits.
  it('waits for the first-run guide to close', () => {
    act(() => useGuide.setState({ phase: 'open' }));
    push(snapshot());
    expect(dialog()).toBeNull();
    act(() => useGuide.getState().finish(false));
    expect(dialog()?.textContent).toContain('소프트웨어 업데이트');
  });

  it('shows progress while downloading, and Cancel stops it', () => {
    push(snapshot({ state: 'downloading', fraction: 0.4 }));
    expect(dialog()?.textContent).toContain('Griffin 3.0.0 다운로드 중…');
    expect(document.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('40');
    click(button('취소'));
    expect(updates.cancel).toHaveBeenCalledOnce();
  });

  it('offers Install Now once downloaded', () => {
    push(snapshot({ state: 'ready' }));
    expect(dialog()?.textContent).toContain('Griffin을 닫고 업데이트한 뒤 다시 열어요.');
    click(button('지금 설치'));
    expect(updates.install).toHaveBeenCalledOnce();
  });

  it('offers Try Again and the release page after a failure', () => {
    push(snapshot({ state: 'failed', message: 'The download failed its SHA-256 check.' }));
    expect(dialog()?.textContent).toContain('The download failed its SHA-256 check.');
    click(button('릴리스 페이지 열기'));
    expect(updates.openRelease).toHaveBeenCalledOnce();
    click(button('다시 시도'));
    expect(updates.download).toHaveBeenCalledOnce();
  });

  it('asks once per release: Remind Me Later holds until a newer one, and the sidebar reopens it', () => {
    push(snapshot());
    click(button('나중에 다시 알림'));
    expect(dialog()).toBeNull();
    push(snapshot({ state: 'idle' }));
    expect(dialog()).toBeNull();
    act(() => openUpdateDialog());
    expect(dialog()).not.toBeNull();
    click(button('나중에 다시 알림'));
    push(snapshot({ state: 'idle' }, '3.0.1'));
    expect(dialog()?.textContent).toContain('Griffin 3.0.1');
  });
});

describe('parseBlocks', () => {
  it('reads headings, lists and paragraphs, and drops HTML comments', () => {
    expect(parseBlocks("<!-- template -->\n## What's Changed\n* One\n* Two\n  continued\n\nFull text\nhere")).toEqual([
      { kind: 'heading', text: "What's Changed" },
      { kind: 'list', items: ['One', 'Two continued'] },
      { kind: 'paragraph', text: 'Full text here' },
    ]);
  });
});
