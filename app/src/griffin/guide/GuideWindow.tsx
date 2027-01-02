import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { trapTab, useModalLayer } from '@/components/modalLayer';

/**
 * The window the guide, the key guide and the choice of AI share: a fixed head
 * and foot around a body that scrolls, so the buttons stay in reach at the
 * app's smallest size (760×560). Clear of the top 32px, which drag the window.
 */
export function GuideWindow({
  title,
  head,
  foot,
  children,
  onClose,
  closeOnScrim = true,
  steady = false,
  ...data
}: {
  /** Names the window to a screen reader. */
  title: string;
  head: ReactNode;
  foot: ReactNode;
  children: ReactNode;
  onClose: () => void;
  /** A click outside closes it; not for the guide, where a slip would end it. */
  closeOnScrim?: boolean;
  /** One height whatever is inside, so a page's buttons are where the last page's were. */
  steady?: boolean;
  [data: `data-${string}`]: string;
}) {
  const id = useId();
  const isTop = useModalLayer();
  const card = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        onClose();
      } else trapTab(e, card.current);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, isTop]);

  // Back to where the keyboard was: asked while drawing, as a button with autoFocus has it before any effect runs.
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const shown = card.current;
    return () => {
      // Still on the page: only StrictMode's trial run in development, and the window keeps the keyboard.
      if (!shown?.isConnected && before?.isConnected) before.focus({ preventScroll: true });
    };
  }, [before]);

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid animate-fade place-items-center bg-scrim px-4 pt-10 pb-4"
      onPointerDown={(e) => closeOnScrim && e.target === e.currentTarget && onClose()}
    >
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className={`flex max-h-[min(640px,calc(100vh-56px))] w-[min(600px,100%)] animate-zoom flex-col overflow-hidden rounded-[20px] bg-page shadow-glass ring-1 ring-white/10 ${steady ? 'h-[520px]' : ''}`}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        {...data}
      >
        <header className="flex flex-none items-center gap-2 border-b-[0.5px] border-divider px-5 py-3">
          <span id={`${id}-title`} className="sr-only">
            {title}
          </span>
          {head}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">{children}</div>
        <footer className="flex flex-none items-center justify-end gap-2 border-t-[0.5px] border-divider px-5 py-3">{foot}</footer>
      </div>
    </div>,
    document.body,
  );
}

/** A bare text button in a window's head. */
export const headButton = 'rounded-pill px-3 py-1.5 type-callout-emphasized text-key transition-colors hover:bg-quinary';
