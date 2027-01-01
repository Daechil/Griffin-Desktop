import { useEffect } from 'react';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { Dialog, DialogButton } from '@/components/Dialog';
import { desktop, type UpdateSnapshot } from '@/desktop';
// GRIFFIN: i18n
import { useT, type I18nKey } from '@/i18n';
import { useGuide } from '@/griffin/guide/guideStore';
import { ReleaseNotes } from './ReleaseNotes';
import { closeUpdateDialog, useSoftwareUpdate, useUpdateDialog } from './softwareUpdate';

/**
 * The desktop app's Software Update popup, the Android app's
 * UpdateAvailableDialog: it opens by itself once per session for each new
 * release of TeamBitChord/BitChord-PC, and the sidebar's Update row opens it
 * again. Download Now fetches this machine's installer (progress fills the
 * bar), then Install Now runs it. Closing it never cancels a download.
 */
export function SoftwareUpdateHost() {
  const snapshot = useSoftwareUpdate();
  const open = useUpdateDialog((s) => s.open);
  const version = snapshot?.available?.version ?? null;

  useEffect(() => {
    if (!version) {
      closeUpdateDialog();
      return;
    }
    if (useUpdateDialog.getState().promptedVersion !== version) {
      useUpdateDialog.setState({ open: true, promptedVersion: version });
    }
  }, [version]);

  // GRIFFIN: an update found during the first-run guide is offered once the guide closes.
  const guideOpen = useGuide((s) => s.phase === 'open');
  if (!open || guideOpen || !snapshot?.available) return null;
  return <UpdateDialog snapshot={snapshot} onClose={closeUpdateDialog} />;
}

// GRIFFIN: brand app name in update prompts.
const INSTALL_HINT_KEYS: Record<UpdateSnapshot['installKind'], I18nKey> = {
  nsis: 'update.hintNsis',
  dmg: 'update.hintDmg',
  appimage: 'update.hintAppimage',
  deb: 'update.hintDeb',
};

export function UpdateDialog({ snapshot, onClose }: { snapshot: UpdateSnapshot; onClose: () => void }) {
  const t = useT();
  const update = snapshot.available!;
  const { download } = snapshot;
  const name = `${GRIFFIN_BRAND.appName} ${update.version}`;
  const updates = desktop?.updates;
  const openRelease = () => void updates?.openRelease();
  const installHint = t(INSTALL_HINT_KEYS[snapshot.installKind], { appName: GRIFFIN_BRAND.appName });

  const message =
    download.state === 'downloading'
      ? t('update.downloading', { name })
      : download.state === 'ready'
        ? t('update.ready', { name, hint: installHint })
        : download.state === 'failed'
          ? t('update.failed', { name })
          : update.asset
            ? t('update.available', { name, current: snapshot.currentVersion })
            : t('update.availableGithub', { name, current: snapshot.currentVersion });

  const actions =
    download.state === 'downloading' ? (
      <DialogButton onClick={() => void updates?.cancel()}>{t('common.cancel')}</DialogButton>
    ) : download.state === 'ready' ? (
      <>
        <DialogButton onClick={onClose}>{t('update.later')}</DialogButton>
        <DialogButton tone="primary" autoFocus onClick={() => void updates?.install()}>
          {t('update.installNow')}
        </DialogButton>
      </>
    ) : download.state === 'failed' ? (
      <>
        <DialogButton onClick={openRelease}>{t('update.openReleases')}</DialogButton>
        <DialogButton tone="primary" autoFocus onClick={() => void updates?.download()}>
          {t('common.retry')}
        </DialogButton>
      </>
    ) : update.asset ? (
      <>
        <DialogButton onClick={onClose}>{t('update.remindLater')}</DialogButton>
        <DialogButton tone="primary" autoFocus onClick={() => void updates?.download()}>
          {t('update.downloadNow')}
        </DialogButton>
      </>
    ) : (
      <>
        <DialogButton onClick={onClose}>{t('update.remindLater')}</DialogButton>
        <DialogButton tone="primary" autoFocus onClick={openRelease}>
          {t('update.openReleases')}
        </DialogButton>
      </>
    );

  const fraction = download.state === 'downloading' ? download.fraction : null;

  return (
    <Dialog role="alertdialog" title={t('update.title')} description={message} onClose={onClose} actions={actions}>
      {(download.state === 'downloading' || download.state === 'failed') && (
        <div className="flex flex-col gap-1.5">
          <div
            className="h-1 overflow-hidden rounded-full bg-quinary"
            role="progressbar"
            aria-label={t('update.downloadProgress')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={fraction === null ? undefined : Math.round(fraction * 100)}
          >
            {download.state === 'downloading' && (
              <div
                className={`h-full rounded-full bg-key transition-[width] duration-150 ${fraction === null ? 'w-1/3 animate-pulse' : ''}`}
                style={fraction === null ? undefined : { width: `${fraction * 100}%` }}
              />
            )}
          </div>
          {download.state === 'failed' && <p className="type-footnote text-destructive">{download.message}</p>}
        </div>
      )}
      {update.notes && (
        <div className="flex flex-col gap-1.5 border-t border-quinary pt-3">
          <h3 className="type-subhead-emphasized text-secondary">{t('update.whatsNew')}</h3>
          <div className="max-h-[220px] overflow-y-auto overscroll-contain pe-1">
            <ReleaseNotes markdown={update.notes} />
          </div>
        </div>
      )}
    </Dialog>
  );
}
