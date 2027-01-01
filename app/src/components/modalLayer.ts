import { useEffect, useRef } from 'react';
import { create } from 'zustand';

/**
 * GRIFFIN: the open popups, in the order they opened, so that one Escape closes
 * only the one on top, and the one-time tips know to stay out of the way.
 */
export const useModalLayers = create<{ layers: readonly symbol[] }>()(() => ({ layers: [] }));

/** Counts this component as an open popup while mounted; the answer says whether it is the one on top. */
export function useModalLayer(): () => boolean {
  const layer = useRef<symbol | null>(null);
  useEffect(() => {
    const mine = Symbol('modal');
    layer.current = mine;
    useModalLayers.setState((s) => ({ layers: [...s.layers, mine] }));
    return () => useModalLayers.setState((s) => ({ layers: s.layers.filter((id) => id !== mine) }));
  }, []);
  return useRef(() => useModalLayers.getState().layers.at(-1) === layer.current).current;
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';

/** Keeps Tab going round inside [container], the popup on top. */
export function trapTab(event: KeyboardEvent, container: HTMLElement | null): void {
  if (event.key !== 'Tab' || !container) return;
  const stops = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const first = stops[0];
  const last = stops.at(-1);
  if (!first || !last) return;
  const at = document.activeElement;
  const outside = !container.contains(at);
  if (event.shiftKey ? at === first || outside : at === last || outside) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}
