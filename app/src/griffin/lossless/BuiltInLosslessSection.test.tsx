// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuiltInLosslessSection } from './BuiltInLosslessSection';
import { useGriffinLossless } from './losslessStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('BuiltInLosslessSection manual verify button (P3-5)', () => {
  it('shows the manual verify button when a held session is pastEnd, and hides it when active', () => {
    const verify = vi.fn().mockResolvedValue(undefined);
    useGriffinLossless.setState({
      loaded: true,
      verify,
      snapshot: {
        autoVerify: true,
        authMode: 'external',
        lastPersistError: null,
        pending: null,
        providers: {
          tidal: {
            id: 'tidal',
            label: 'Tidal',
            enabled: true,
            priority: 0,
            verified: true,
            expired: false,
            expiresAtMs: null,
            pastEnd: true,
            suppressed: false,
            refusedUntilMs: null,
          },
          qobuz: {
            id: 'qobuz',
            label: 'Qobuz',
            enabled: true,
            priority: 1,
            verified: true,
            expired: false,
            expiresAtMs: Date.parse('2099-01-01T00:00:00.000Z'),
            pastEnd: false,
            suppressed: false,
            refusedUntilMs: null,
          },
        },
      },
    });

    act(() => {
      root.render(<BuiltInLosslessSection />);
    });

    const buttons = Array.from(host.querySelectorAll('button')).map((b) => b.textContent?.trim());
    // Tidal (pastEnd=true) shows manual Verify button; Qobuz (active) does not
    const verifyButtons = Array.from(host.querySelectorAll('button')).filter(
      (b) => b.textContent?.trim() === '인증' || b.textContent?.trim() === 'Verify',
    );
    expect(verifyButtons, `buttons: ${buttons.join(', ')}`).toHaveLength(1);
    act(() => verifyButtons[0]!.click());
    expect(verify).toHaveBeenCalledWith('tidal');
  });
});
