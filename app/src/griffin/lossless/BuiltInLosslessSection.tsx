import { useEffect, useState } from 'react';
import { Toggle } from '@/pages/IntegrationSettings';
import { settingsUi } from '@/pages/settingsStyles';
import { ensureLosslessLoaded, useGriffinLossless } from './losslessStore';
import type { LosslessProviderId, LosslessProviderSnapshot } from './types';

/** Formats session expiry time: short time when today, short date + time otherwise. */
function formatSessionEnd(ms: number): string {
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function statusLine(provider: LosslessProviderSnapshot, autoVerify: boolean): { text: string; tone: string; dot: string } {
  if (provider.verified) {
    const until = provider.expiresAtMs ? `Verified · until ${formatSessionEnd(provider.expiresAtMs)}` : 'Verified';
    return { text: until, tone: 'text-secondary', dot: 'bg-green' };
  }
  if (provider.enabled && autoVerify) {
    return { text: 'Needs verifying · asked next time the app opens', tone: 'text-secondary', dot: 'bg-tertiary' };
  }
  if (provider.expired) {
    return { text: 'Verification expired · turn on again', tone: 'text-red', dot: 'bg-red' };
  }
  return { text: 'Verifies when turned on', tone: 'text-secondary', dot: 'bg-tertiary' };
}

/**
 * Built-in Tidal & Qobuz lossless sources section, mounted at the top of AddonsPage.
 * Keeps English labels matching Phase 0/1 UI (Phase 3 handles Korean localization).
 */
export function BuiltInLosslessSection() {
  const loaded = useGriffinLossless((s) => s.loaded);
  const snapshot = useGriffinLossless((s) => s.snapshot);
  const setEnabled = useGriffinLossless((s) => s.setEnabled);
  const setAutoVerify = useGriffinLossless((s) => s.setAutoVerify);
  const verify = useGriffinLossless((s) => s.verify);
  const verifyAll = useGriffinLossless((s) => s.verifyAll);
  const renewNow = useGriffinLossless((s) => s.renewNow);

  const [renewingId, setRenewingId] = useState<LosslessProviderId | null>(null);

  useEffect(() => {
    void ensureLosslessLoaded();
  }, []);

  if (!loaded || !snapshot) return null;

  const providers = [snapshot.providers.tidal, snapshot.providers.qobuz];
  const bothVerified = providers.every((p) => p.verified);
  const verifying = snapshot.pending !== null;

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
      <h2 className={settingsUi.sectionHeader}>Built-in Lossless</h2>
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
                    {isRenewing ? 'Renewing…' : 'Renew now'}
                  </button>
                )}
                {!provider.verified && provider.enabled && (
                  <button
                    type="button"
                    className={settingsUi.inlineButton}
                    disabled={verifying}
                    onClick={() => void verify(provider.id)}
                  >
                    Verify
                  </button>
                )}
                <input
                  type="checkbox"
                  className={settingsUi.switch}
                  checked={provider.enabled}
                  onChange={(e) => void setEnabled(provider.id, e.currentTarget.checked)}
                  aria-label={`Use ${provider.label}`}
                />
              </div>
            </div>
          );
        })}

        <div className={`${settingsUi.row} gap-4`}>
          <div className={settingsUi.rowText}>
            <span>Verify Tidal + Qobuz</span>
            <span className={settingsUi.rowDetail}>
              Enable and verify both built-in lossless sources in one step
            </span>
          </div>
          <button
            type="button"
            className={settingsUi.primaryButton}
            disabled={bothVerified || verifying}
            onClick={() => void verifyAll()}
          >
            {bothVerified ? 'Verified' : verifying ? 'Verifying…' : 'Verify Tidal + Qobuz'}
          </button>
        </div>

        <Toggle
          label="Auto re-verify on expiry"
          detail="Keep enabled sources switched on and prompt for verification automatically when the window is focused."
          checked={snapshot.autoVerify}
          onChange={(on) => void setAutoVerify(on)}
        />
      </section>

      {snapshot.lastPersistError && (
        <p className={`${settingsUi.footer} text-red`}>
          Secure storage warning: {snapshot.lastPersistError}
        </p>
      )}

      <p className={settingsUi.footer}>
        Built-in Tidal and Qobuz stream FLAC without adding an external addon server. A brief audio gap may occur
        when switching from YouTube to a lossless FLAC stream mid-track unless Direct Source Stream is enabled.
      </p>
    </>
  );
}
