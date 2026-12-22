import { lazy, Suspense } from 'react';
import { useUi } from '@/state/ui';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { UpNext } from './UpNext';

// am-lyrics is large; it loads the first time the panel opens (prompt §3).
const LyricsPanel = lazy(() => import('./LyricsPanel').then((m) => ({ default: m.LyricsPanel })));

/** Up Next / Lyrics glass panel (report §7). */
export function SidePanel({ suppressed = false }: { suppressed?: boolean }) {
  const t = useT();
  const panel = useUi((s) => s.sidePanel);
  // Hidden under the full-screen player, which has its own lyrics: one am-lyrics at a time.
  const fullScreen = useUi((s) => s.fullScreen);
  if (!panel || fullScreen || suppressed) return null;

  return (
    // GRIFFIN: below 1200px the panel stops above the player pill, which keeps its full width.
    <aside
      className="absolute inset-y-0 right-0 z-(--z-web-chrome) flex w-(--side-panel-width) animate-slide-in flex-col glass-material shadow-glass will-change-transform [contain:layout_style] max-sm:w-full sm:max-[1200px]:bottom-[calc(var(--player-pill-height)+var(--player-bottom-offset)*2)]"
      aria-label={panel === 'up-next' ? t('player.upNext') : t('player.lyrics')}
    >
      {panel === 'up-next' ? (
        <UpNext sidePanel />
      ) : (
        <Suspense fallback={null}>
          <LyricsPanel />
        </Suspense>
      )}
    </aside>
  );
}
