import { useCallback, type ReactNode } from 'react';
import { useRememberedConfirm } from '@/components/ConfirmDialog';
import { usePlayer } from '@/state/player';
// GRIFFIN: i18n
import { useT } from '@/i18n';

/** Set once the user ticks "Don't show this again". */
const DISMISSED_KEY = 'bitchord:automix-memory-warning';

/**
 * Turning Automix on, through a warning about its memory use until the user
 * dismisses it for good (Settings → Crossfade, and the Up Next menu).
 * Analysing a new song runs essentia and two ONNX models
 * (playback/automix/analysis), measured at up to ~1 GB for about a minute;
 * between songs it uses no more than without Automix.
 *
 * Render `dialog` wherever `turnOn` is called from.
 */
export function useTurnOnAutomix(): { turnOn: () => void; dialog: ReactNode } {
  const t = useT();
  const enable = useCallback(() => usePlayer.getState().setAutomix(true), []);
  const { ask, dialog } = useRememberedConfirm(DISMISSED_KEY, enable, {
    title: t('automixWarning.title'),
    confirmLabel: t('automixWarning.confirm'),
    children: (
      <>
        <p>{t('automixWarning.body1')}</p>
        <p>{t('automixWarning.body2')}</p>
      </>
    ),
  });

  const turnOn = useCallback(() => {
    if (!usePlayer.getState().automix) ask();
  }, [ask]);

  return { turnOn, dialog };
}
