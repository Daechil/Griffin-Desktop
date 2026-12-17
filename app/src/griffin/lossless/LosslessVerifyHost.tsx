import { useEffect, useState } from 'react';
import { Dialog, DialogButton } from '@/components/Dialog';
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

function stageHint(stage: LosslessVerifyStage): string {
  switch (stage) {
    case 'PREPARING':
      return 'Connecting to the verification service…';
    case 'WAITING_BROWSER':
      return 'Complete the Cloudflare check in your browser. Griffin finishes by itself.';
    case 'POPUP_BLOCKED':
      return "Your browser blocked the popup. Press 'Open the check' in the browser tab.";
    case 'POPUP_CLOSED':
      return "The verification popup was closed. Click 'Reopen browser' below to continue.";
    case 'TAB_CLOSED':
      return "The verification tab was closed. Click 'Reopen browser' to open it again.";
    case 'BROWSER_DISCONNECTED':
      return 'Lost connection to the browser tab. Reopen the browser or copy the link into another browser.';
    case 'BROWSER_UNREACHABLE':
      return "Browser didn't open? Reopen it below or copy the link into another browser.";
    case 'EXCHANGING':
      return 'Verified! Saving your session…';
  }
}

/**
 * Global host for built-in Tidal/Qobuz verification:
 * - Shows verification progress modal with 350ms PREPARING debounce (silent grants never flash)
 * - Triggers `autoVerify` when the main window gains focus
 * - Displays expiry / renewal / verified notices as toasts
 */
export function LosslessVerifyHost() {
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
  const hint = stageHint(pending.stage);

  const handleCopyLink = async () => {
    const ok = await copyRelayUrl();
    if (ok) toast('Verification link copied');
  };

  return (
    <Dialog
      title={`${queuePrefix}Verify ${pending.label}`}
      onClose={() => void cancelVerify()}
      actions={
        <>
          <DialogButton onClick={() => void cancelVerify()}>Cancel</DialogButton>
          {pending.error !== null ? (
            <DialogButton tone="primary" onClick={() => void retryVerify()}>
              Try again
            </DialogButton>
          ) : pending.relayUrl && pending.stage !== 'EXCHANGING' ? (
            <>
              <DialogButton onClick={() => void handleCopyLink()}>Copy link</DialogButton>
              <DialogButton tone="primary" onClick={() => void reopenBrowser()}>
                Reopen browser
              </DialogButton>
            </>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className={`type-body ${interrupted ? 'text-amber-300' : 'text-secondary'}`}>{hint}</p>
        {pending.error !== null ? (
          <p className="type-callout text-red">{pending.error}</p>
        ) : !interrupted ? (
          <div className="flex items-center gap-2 type-callout text-tertiary">
            <span
              className="inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent"
              aria-hidden
            />
            <span>{pending.stage === 'EXCHANGING' ? 'Completing…' : 'Waiting…'}</span>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
