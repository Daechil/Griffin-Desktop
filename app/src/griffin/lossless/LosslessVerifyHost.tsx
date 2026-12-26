import { useEffect, useState } from 'react';
import { Dialog, DialogButton } from '@/components/Dialog';
import { useT, type I18nKey } from '@/i18n';
import { toast } from '@/state/toast';
import { ensureLosslessLoaded, subscribeLosslessNotices, useGriffinLossless } from './losslessStore';
import type { LosslessVerifyStage } from './types';

const PREPARING_DEBOUNCE_MS = 350;

const INTERRUPTED_STAGES = new Set<LosslessVerifyStage>([
  'POPUP_BLOCKED',
  'POPUP_CLOSED',
  'TAB_CLOSED',
  'BROWSER_DISCONNECTED',
  'BROWSER_UNREACHABLE',
]);

const STAGE_HINT_KEYS: Record<LosslessVerifyStage, I18nKey> = {
  PREPARING: 'lossless.stagePreparing',
  WAITING_BROWSER: 'lossless.stageWaitingBrowser',
  POPUP_BLOCKED: 'lossless.stagePopupBlocked',
  POPUP_CLOSED: 'lossless.stagePopupClosed',
  TAB_CLOSED: 'lossless.stageTabClosed',
  BROWSER_DISCONNECTED: 'lossless.stageBrowserDisconnected',
  BROWSER_UNREACHABLE: 'lossless.stageBrowserUnreachable',
  EXCHANGING: 'lossless.stageExchanging',
};

/**
 * Global host for built-in Tidal/Qobuz verification:
 * - Shows verification progress modal with 350ms PREPARING debounce (silent grants never flash)
 * - Triggers `autoVerify` when the main window gains focus
 * - Displays expiry / renewal / verified notices as toasts
 */
export function LosslessVerifyHost() {
  const t = useT();
  const snapshot = useGriffinLossless((s) => s.snapshot);
  const cancelVerify = useGriffinLossless((s) => s.cancelVerify);
  const retryVerify = useGriffinLossless((s) => s.retryVerify);
  const reopenBrowser = useGriffinLossless((s) => s.reopenBrowser);
  const copyRelayUrl = useGriffinLossless((s) => s.copyRelayUrl);
  const notifyWindowFocus = useGriffinLossless((s) => s.notifyWindowFocus);

  const pending = snapshot?.pending ?? null;
  const autoVerify = snapshot?.autoVerify ?? false;

  useEffect(() => {
    void ensureLosslessLoaded();
    return subscribeLosslessNotices((notice) => {
      toast(notice.message);
    });
  }, []);

  // Auto-verify enabled unverified sources when window is focused (and on initial mount if focused).
  useEffect(() => {
    if (!autoVerify) return;
    if (typeof document !== 'undefined' && document.hasFocus()) {
      void notifyWindowFocus();
    }
    const onFocus = () => void notifyWindowFocus();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [autoVerify, notifyWindowFocus]);

  // Debounce PREPARING stage for 350ms so silent broker grants finish without flashing a dialog.
  const [showPreparing, setShowPreparing] = useState(false);
  useEffect(() => {
    if (!pending) {
      setShowPreparing(false);
      return;
    }
    if (pending.stage !== 'PREPARING' || pending.error !== null) {
      setShowPreparing(true);
      return;
    }
    setShowPreparing(false);
    const timer = window.setTimeout(() => setShowPreparing(true), PREPARING_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [pending?.attemptId, pending?.stage, pending?.error]);

  if (!pending || !showPreparing) return null;

  const queuePrefix = pending.queueTotal > 1 ? `(${pending.queueIndex}/${pending.queueTotal}) ` : '';
  const interrupted = pending.error === null && INTERRUPTED_STAGES.has(pending.stage);
  const inApp = pending.authMode === 'in-app';
  const hint = t(
    inApp && pending.stage === 'WAITING_BROWSER' ? 'lossless.stageWaitingWindow' : STAGE_HINT_KEYS[pending.stage],
  );

  const handleCopyLink = async () => {
    const ok = await copyRelayUrl();
    if (ok) toast(t('lossless.linkCopied'));
  };

  return (
    <Dialog
      title={t('lossless.verifyDialogTitle', { prefix: queuePrefix, label: pending.label })}
      onClose={() => void cancelVerify()}
      actions={
        <>
          <DialogButton onClick={() => void cancelVerify()}>{t('common.cancel')}</DialogButton>
          {inApp && (pending.error !== null || (pending.hasRelayUrl && pending.stage !== 'EXCHANGING')) && (
            <DialogButton onClick={() => void reopenBrowser()}>{t('lossless.openInBrowser')}</DialogButton>
          )}
          {pending.error !== null ? (
            <DialogButton tone="primary" onClick={() => void retryVerify()}>
              {t('common.retry')}
            </DialogButton>
          ) : !inApp && pending.hasRelayUrl && pending.stage !== 'EXCHANGING' ? (
            <>
              <DialogButton onClick={() => void handleCopyLink()}>{t('lossless.copyLink')}</DialogButton>
              <DialogButton tone="primary" onClick={() => void reopenBrowser()}>
                {t('lossless.reopenBrowser')}
              </DialogButton>
            </>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {/* In-app errors say what to do next; "finish the check in the window" would contradict them. */}
        {!(inApp && pending.error !== null) && (
          <p className={`type-body ${interrupted ? 'text-amber-300' : 'text-secondary'}`}>{hint}</p>
        )}
        {pending.error !== null ? (
          <p className="type-callout text-red">{pending.error}</p>
        ) : !interrupted ? (
          <div className="flex items-center gap-2 type-callout text-tertiary">
            <span
              className="inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent"
              aria-hidden
            />
            <span>{pending.stage === 'EXCHANGING' ? t('lossless.completing') : t('lossless.waiting')}</span>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
