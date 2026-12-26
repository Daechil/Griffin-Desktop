import { useCallback, useRef, type ReactNode } from 'react';
import { useRememberedConfirm } from '@/components/ConfirmDialog';
import { useT } from '@/i18n';

/** Set once the user confirms with "Don't show this again" ticked. */
const DISMISSED_KEY = 'griffin:lossless-cutoff-warning';

/**
 * Turning a built-in lossless source on, through a warning that playback can
 * briefly cut out when a song switches from YouTube to FLAC, until the user
 * dismisses it for good. `turnOn(action)` runs [action] once confirmed.
 *
 * Render `dialog` wherever `turnOn` is called from.
 */
export function useTurnOnLossless(): { turnOn: (action: () => void) => void; dialog: ReactNode } {
  const t = useT();
  const requested = useRef<() => void>(() => {});
  const run = useCallback(() => requested.current(), []);
  const { ask, dialog } = useRememberedConfirm(DISMISSED_KEY, run, {
    title: t('losslessWarning.title'),
    confirmLabel: t('losslessWarning.confirm'),
    children: (
      <>
        <p>{t('losslessWarning.body1')}</p>
        <p>{t('losslessWarning.body2')}</p>
      </>
    ),
  });

  const turnOn = useCallback(
    (action: () => void) => {
      requested.current = action;
      ask();
    },
    [ask],
  );

  return { turnOn, dialog };
}
