import { useEffect, useState } from 'react';
import { Toggle } from '@/pages/IntegrationSettings';
import { settingsUi } from '@/pages/settingsStyles';
import { useLocale, useT } from '@/i18n';
import { useTurnOnLossless } from './LosslessCutoffWarning';
import { ensureLosslessLoaded, isProviderRefused, useGriffinLossless } from './losslessStore';
import type { LosslessProviderId, LosslessProviderSnapshot } from './types';

/** Formats session expiry time: short time when today, short date + time otherwise. */
function formatSessionEnd(ms: number, locale: string): string {
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * Built-in Tidal & Qobuz lossless sources section, mounted at the top of AddonsPage.
 */
export function BuiltInLosslessSection() {
  const t = useT();
  const locale = useLocale((s) => s.locale);
  const loaded = useGriffinLossless((s) => s.loaded);
  const snapshot = useGriffinLossless((s) => s.snapshot);
  const setEnabled = useGriffinLossless((s) => s.setEnabled);
  const setAutoVerify = useGriffinLossless((s) => s.setAutoVerify);
  const setAuthMode = useGriffinLossless((s) => s.setAuthMode);
  const verify = useGriffinLossless((s) => s.verify);
  const verifyAll = useGriffinLossless((s) => s.verifyAll);
  const renewNow = useGriffinLossless((s) => s.renewNow);

  const { turnOn, dialog: cutoffWarning } = useTurnOnLossless();

  const [renewingId, setRenewingId] = useState<LosslessProviderId | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    void ensureLosslessLoaded();
  }, []);

  const nowMs = Date.now();
  const nextRefusalEndMs = snapshot
    ? [snapshot.providers.tidal.refusedUntilMs, snapshot.providers.qobuz.refusedUntilMs]
        .filter((ms): ms is number => typeof ms === 'number' && ms > nowMs)
        .sort((a, b) => a - b)[0] ?? null
    : null;
  useEffect(() => {
    if (nextRefusalEndMs === null) return;
    const timer = window.setTimeout(() => setTick((n) => n + 1), Math.max(1, nextRefusalEndMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextRefusalEndMs, tick]);

  if (!loaded || !snapshot) return null;

  const statusLine = (provider: LosslessProviderSnapshot, autoVerify: boolean): { text: string; tone: string; dot: string } => {
    if (provider.verified) {
      if (isProviderRefused(provider, nowMs)) {
        return { text: t('lossless.providerRefusedUntil', { time: formatSessionEnd(provider.refusedUntilMs!, locale) }), tone: 'text-secondary', dot: 'bg-tertiary' };
      }
      const until = provider.expiresAtMs
        ? t('lossless.verifiedUntil', { time: formatSessionEnd(provider.expiresAtMs, locale) })
        : t('lossless.verified');
      return { text: until, tone: 'text-secondary', dot: 'bg-green' };
    }
    if (provider.enabled && autoVerify) {
      return { text: t('lossless.needsVerifying'), tone: 'text-secondary', dot: 'bg-tertiary' };
    }
    if (provider.expired) {
      return { text: t('lossless.expired'), tone: 'text-red', dot: 'bg-red' };
    }
    return { text: t('lossless.verifiesOnToggle'), tone: 'text-secondary', dot: 'bg-tertiary' };
  };

  const providers = [snapshot.providers.tidal, snapshot.providers.qobuz];
  const bothVerified = providers.every((p) => p.verified && !p.pastEnd);
  const verifying = snapshot.pending !== null;

  const handleToggle = (id: LosslessProviderId, on: boolean) => {
    if (on) turnOn(() => void setEnabled(id, true));
    else void setEnabled(id, false);
  };

  // Verifying both also turns on whichever is off; with both on already, it only verifies.
  const handleVerifyBoth = () => {
    if (providers.every((p) => p.enabled)) void verifyAll();
    else turnOn(() => void verifyAll());
  };

  const handleRenew = async (id: LosslessProviderId) => {
    setRenewingId(id);
    try {
      await renewNow(id);
    } finally {
      setRenewingId((current) => (current === id ? null : current));
    }
  };

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>{t('lossless.sectionTitle')}</h2>
      <section className={settingsUi.group}>
        {providers.map((provider) => {
          const status = statusLine(provider, snapshot.autoVerify);
          const isRenewing = renewingId === provider.id;
          return (
            <div key={provider.id} className={`${settingsUi.row} flex-wrap gap-y-2`}>
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <span className={`mt-[7px] size-2 flex-none rounded-full ${status.dot}`} aria-hidden />
                <div className={`${settingsUi.rowText} min-w-0`}>
                  <span className="truncate">{provider.label}</span>
                  <span className={`${settingsUi.rowDetail} ${status.tone}`}>{status.text}</span>
                </div>
              </div>
              <div className="flex flex-none items-center gap-2">
                {provider.verified && (
                  <button
                    type="button"
                    className={settingsUi.inlineButton}
                    disabled={isRenewing}
                    onClick={() => void handleRenew(provider.id)}
                  >
                    {isRenewing ? t('lossless.renewing') : t('lossless.renewNow')}
                  </button>
                )}
                {(!provider.verified || provider.pastEnd) && provider.enabled && (
                  <button
                    type="button"
                    className={settingsUi.inlineButton}
                    disabled={verifying}
                    onClick={() => void verify(provider.id)}
                  >
                    {t('lossless.verify')}
                  </button>
                )}
                <input
                  type="checkbox"
                  className={settingsUi.switch}
                  checked={provider.enabled}
                  onChange={(e) => handleToggle(provider.id, e.currentTarget.checked)}
                  aria-label={t('lossless.useProvider', { label: provider.label })}
                />
              </div>
            </div>
          );
        })}

        <div className={`${settingsUi.row} flex-wrap gap-x-4 gap-y-2`}>
          <div className={`${settingsUi.rowText} min-w-0 flex-1`}>
            <span>{t('lossless.verifyBothTitle')}</span>
            <span className={settingsUi.rowDetail}>{t('lossless.verifyBothDetail')}</span>
          </div>
          <button
            type="button"
            className={`${settingsUi.primaryButton} flex-none whitespace-nowrap`}
            disabled={bothVerified || verifying}
            onClick={handleVerifyBoth}
          >
            {bothVerified ? t('lossless.verified') : verifying ? t('lossless.verifying') : t('lossless.verifyBothTitle')}
          </button>
        </div>

        <Toggle
          label={t('lossless.autoReverifyLabel')}
          detail={t('lossless.autoReverifyDetail')}
          checked={snapshot.autoVerify}
          onChange={(on) => void setAutoVerify(on)}
        />

        <Toggle
          label={t('lossless.externalBrowserLabel')}
          detail={t('lossless.externalBrowserDetail')}
          checked={snapshot.authMode === 'external'}
          onChange={(on) => void setAuthMode(on ? 'external' : 'in-app')}
        />
      </section>

      {snapshot.lastPersistError && (
        <p className={`${settingsUi.footer} text-red`}>
          {t('lossless.secureStorageWarning', {
            error: snapshot.lastPersistError.includes('OS secure storage unavailable')
              ? t('lossless.persistUnavailable')
              : snapshot.lastPersistError.includes('Failed to encrypt')
                ? t('lossless.persistEncryptFailed')
                : snapshot.lastPersistError.includes('Failed to write')
                  ? t('lossless.persistWriteFailed')
                  : snapshot.lastPersistError,
          })}
        </p>
      )}

      <p className={settingsUi.footer}>{t('lossless.footer')}</p>
      {cutoffWarning}
    </>
  );
}
