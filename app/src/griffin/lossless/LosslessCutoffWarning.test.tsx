// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocale } from '@/i18n';
import { BuiltInLosslessSection } from './BuiltInLosslessSection';
import { useGriffinLossless } from './losslessStore';
import type { LosslessProviderId, LosslessProviderSnapshot } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DISMISSED_KEY = 'griffin:lossless-cutoff-warning';
const VERIFY_BOTH = 'Tidal + Qobuz 한 번에 인증';

let host: HTMLDivElement;
let root: Root;
const setEnabled = vi.fn<(id: LosslessProviderId, enabled: boolean) => Promise<void>>();
const verify = vi.fn<(id: LosslessProviderId) => Promise<void>>();
const verifyAll = vi.fn<() => Promise<void>>();
const renewNow = vi.fn<(id: LosslessProviderId) => Promise<number | null>>();

beforeEach(() => {
  localStorage.clear();
  useLocale.setState({ locale: 'ko' });
  setEnabled.mockReset().mockResolvedValue(undefined);
  verify.mockReset().mockResolvedValue(undefined);
  verifyAll.mockReset().mockResolvedValue(undefined);
  renewNow.mockReset().mockResolvedValue(null);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  useLocale.setState({ locale: 'ko' });
});

function provider(id: LosslessProviderId, enabled: boolean, verified: boolean): LosslessProviderSnapshot {
  return {
    id,
    label: id === 'tidal' ? 'Tidal' : 'Qobuz',
    enabled,
    priority: id === 'tidal' ? 0 : 1,
    verified,
    expired: false,
    expiresAtMs: null,
    pastEnd: false,
    suppressed: false,
    refusedUntilMs: null,
  };
}

function render(on: { tidal?: boolean; qobuz?: boolean; verified?: boolean } = {}) {
  const verified = on.verified ?? false;
  useGriffinLossless.setState({
    loaded: true,
    setEnabled,
    verify,
    verifyAll,
    renewNow,
    snapshot: {
      autoVerify: true,
      authMode: 'external',
      lastPersistError: null,
      pending: null,
      providers: {
        tidal: provider('tidal', on.tidal ?? false, verified),
        qobuz: provider('qobuz', on.qobuz ?? false, verified),
      },
    },
  });
  act(() => root.render(<BuiltInLosslessSection />));
}

const dialog = () => document.querySelector('[role=alertdialog]');
const toggle = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label} 사용"]`)!;
const button = (label: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const click = (el: HTMLElement) => act(async () => el.click());
const confirm = () => click(button('켜기', dialog()!));
const cancel = () => click(button('취소', dialog()!));
const tickDontShowAgain = () => click(dialog()!.querySelector<HTMLInputElement>('input[type=checkbox]')!);

const enables: [string, () => HTMLElement, () => void][] = [
  ['Tidal', () => toggle('Tidal'), () => expect(setEnabled.mock.calls).toEqual([['tidal', true]])],
  ['Qobuz', () => toggle('Qobuz'), () => expect(setEnabled.mock.calls).toEqual([['qobuz', true]])],
  ['both', () => button(VERIFY_BOTH), () => expect(verifyAll).toHaveBeenCalledOnce()],
];

const expectNothingEnabled = () => {
  expect(setEnabled).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(verifyAll).not.toHaveBeenCalled();
};

describe('lossless cutoff warning', () => {
  it.each(enables)('warns before turning on %s, and confirming runs only that action', async (name, control, expectDone) => {
    render();
    await click(control());
    expect(dialog()?.textContent).toContain('YouTube');
    expect(dialog()?.textContent).toContain('끊길 수 있어요');
    expect(dialog()?.textContent).toContain('다시 보지 않기');
    expectNothingEnabled();

    await confirm();
    expect(dialog()).toBeNull();
    expectDone();
    expect(setEnabled.mock.calls.length + verifyAll.mock.calls.length, name).toBe(1);
    expect(localStorage.getItem(DISMISSED_KEY)).toBeNull();
  });

  it.each(enables)('leaves everything off when %s is cancelled', async (_name, control) => {
    render();
    await click(control());
    await cancel();
    expect(dialog()).toBeNull();
    expectNothingEnabled();
    expect(toggle('Tidal').checked).toBe(false);
    expect(toggle('Qobuz').checked).toBe(false);
  });

  it('cancels on Escape', async () => {
    render();
    await click(toggle('Tidal'));
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(dialog()).toBeNull();
    expectNothingEnabled();
  });

  it('runs the action clicked last, not one cancelled before it', async () => {
    render();
    await click(toggle('Tidal'));
    await cancel();
    await click(toggle('Qobuz'));
    await confirm();
    expect(setEnabled.mock.calls).toEqual([['qobuz', true]]);
  });

  it('turns a source off without asking', async () => {
    render({ tidal: true, qobuz: true });
    await click(toggle('Tidal'));
    await click(toggle('Qobuz'));
    expect(dialog()).toBeNull();
    expect(setEnabled.mock.calls).toEqual([
      ['tidal', false],
      ['qobuz', false],
    ]);
  });

  it('verifies sources that are already on without asking', async () => {
    render({ tidal: true, qobuz: true });
    await click(button('인증'));
    expect(verify).toHaveBeenCalledWith('tidal');
    await click(button(VERIFY_BOTH));
    expect(verifyAll).toHaveBeenCalledOnce();
    expect(dialog()).toBeNull();
  });

  it('renews a verified source without asking', async () => {
    render({ tidal: true, qobuz: true, verified: true });
    await click(button('지금 갱신'));
    expect(renewNow).toHaveBeenCalledWith('tidal');
    expect(dialog()).toBeNull();
  });

  it('asks for "verify both" while one of the two is still off', async () => {
    render({ tidal: true });
    await click(button(VERIFY_BOTH));
    expect(dialog()).not.toBeNull();
    expect(verifyAll).not.toHaveBeenCalled();
  });

  it('stops asking, for every way of turning lossless on, once "don\'t show again" is confirmed', async () => {
    render();
    await click(toggle('Tidal'));
    await tickDontShowAgain();
    await confirm();
    expect(localStorage.getItem(DISMISSED_KEY)).toBe('dismissed');

    await click(toggle('Qobuz'));
    await click(button(VERIFY_BOTH));
    expect(dialog()).toBeNull();
    expect(setEnabled.mock.calls).toEqual([
      ['tidal', true],
      ['qobuz', true],
    ]);
    expect(verifyAll).toHaveBeenCalledOnce();
  });

  it('forgets "don\'t show again" when cancelled', async () => {
    render();
    await click(toggle('Tidal'));
    await tickDontShowAgain();
    await cancel();
    expect(localStorage.getItem(DISMISSED_KEY)).toBeNull();

    await click(toggle('Tidal'));
    expect(dialog()?.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(false);
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it('still turns the source on when the choice cannot be saved', async () => {
    render();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage full');
    });
    await click(toggle('Tidal'));
    await tickDontShowAgain();
    await confirm();
    expect(setEnabled.mock.calls).toEqual([['tidal', true]]);
  });

  it('warns in English', async () => {
    useLocale.setState({ locale: 'en' });
    render();
    await click(host.querySelector<HTMLInputElement>('input[aria-label="Use Tidal"]')!);
    expect(dialog()?.textContent).toContain('briefly cut out');
    expect(button('Turn On', dialog()!)).toBeDefined();
  });
});
