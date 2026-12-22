// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const transferTo = vi.hoisted(() => vi.fn());
vi.mock('./session', async (original) => ({ ...(await original<typeof import('./session')>()), transferTo, rescan: vi.fn() }));
const { DevicesButton } = await import('./DevicesButton');
const { useConnect } = await import('./session');

it('says so too when the phone that plays is chosen again', async () => {
  const phone = { id: 'phone', name: 'Pixel', platform: 'android', form: 'phone', paired: true, connected: true, state: null, stateAt: 0, queue: null, addons: null };
  useConnect.setState({ remote: 'phone', snapshot: { enabled: true, name: 'PC', form: 'desktop', devices: [phone], pairing: null } as never });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><DevicesButton className="" /></MemoryRouter>));
  await act(async () => host.querySelector('button')!.click());
  const row = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Pixel'))!;
  await act(async () => row.click());
  expect(transferTo).toHaveBeenCalledWith('phone');
  act(() => root.unmount());
});
