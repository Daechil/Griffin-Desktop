// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';
import { useModalLayers } from './modalLayer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('gives Escape to the popup on top only, and counts the ones open', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const lower = vi.fn();
  const upper = vi.fn();
  const esc = () => act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  const show = (both: boolean) =>
    act(() =>
      root.render(
        <>
          <Dialog title="lower" actions={null} onClose={() => lower()} />
          {both && <Dialog title="upper" actions={null} onClose={() => upper()} />}
        </>,
      ),
    );
  show(false);
  show(true);
  expect(useModalLayers.getState().layers).toHaveLength(2);
  esc();
  expect(upper).toHaveBeenCalledOnce();
  expect(lower).not.toHaveBeenCalled();
  show(false);
  esc();
  expect(lower).toHaveBeenCalledOnce();
  act(() => root.unmount());
  expect(useModalLayers.getState().layers).toHaveLength(0);
});
