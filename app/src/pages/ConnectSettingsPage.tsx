import { Laptop, Monitor, Plus, Smartphone, Wifi } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ConnectAddon, ConnectDevice } from '@bitchord/shared/connect';
import { ensureAddonsLoaded, useAddons } from '@/addons/store';
import { PageHeader } from '@/components/PageHeader';
import { forgetDevice, hasAddon, installAddon, pairWith, rescan, setConnect, useConnect } from '@/connect/session';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { Tip } from '@/griffin/guide/tips';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/**
 * Settings → Connect to Phone: the desktop half of Connect. Whether
 * phones on this network can be played on, what this computer is called on
 * them, the phones paired with it, and each one's addons, to add here.
 */
export default function ConnectSettingsPage() {
  const t = useT();
  const snapshot = useConnect((s) => s.snapshot);
  const [name, setName] = useState<string | null>(null);
  useEffect(() => void rescan(), []);
  useEffect(() => void ensureAddonsLoaded(), []);
  // Re-render when this computer's own addons change, so "Added" shows.
  useAddons((s) => s.sources);

  const devices = snapshot?.devices ?? [];
  const paired = devices.filter((d) => d.paired);
  const found = devices.filter((d) => !d.paired);

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.connectTitle')} back fallback="/settings" />
      <div className={settingsUi.body}>
        {/* GRIFFIN: one-time tip */}
        <Tip id="connect" when={snapshot !== null && paired.length === 0} title={t('tip.connect.title')} text={t('tip.connect.text')} />
        <section className={settingsUi.group}>
          <Toggle
            label={t('settingsConnect.findPhonesLabel')}
            detail={t('settingsConnect.findPhonesDetail')}
            icon={<Wifi size={18} />}
            checked={snapshot?.enabled ?? true}
            onChange={(on) => void setConnect({ enabled: on })}
          />
          <div className={settingsUi.controlRow}>
            <span className={settingsUi.rowIcon}>{snapshot?.form === 'desktop' ? <Monitor size={18} /> : <Laptop size={18} />}</span>
            <span className={settingsUi.rowText}>
              <span>{t('settingsConnect.nameLabel')}</span>
              <span className={settingsUi.rowDetail}>{t('settingsConnect.nameDetail')}</span>
            </span>
            <input
              className={settingsUi.input}
              value={name ?? snapshot?.name ?? ''}
              maxLength={60}
              onChange={(e) => setName(e.currentTarget.value)}
              onBlur={() => {
                if (name !== null) void setConnect({ name: name.trim() || null });
                setName(null);
              }}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
          </div>
          <div className={settingsUi.controlRow}>
            <span className={settingsUi.rowIcon} />
            <span className={settingsUi.rowText}>
              <span>{t('settingsConnect.showAsLabel')}</span>
              <span className={settingsUi.rowDetail}>{t('settingsConnect.showAsDetail')}</span>
            </span>
            <span className="flex gap-1.5">
              {(['laptop', 'desktop'] as const).map((form) => (
                <button
                  key={form}
                  className={snapshot?.form === form ? settingsUi.primaryButton : settingsUi.secondaryButton}
                  onClick={() => void setConnect({ form })}
                >
                  {form === 'laptop' ? t('settingsConnect.laptop') : t('settingsConnect.desktop')}
                </button>
              ))}
            </span>
          </div>
        </section>

        <h2 className={settingsUi.sectionHeader}>{t('settingsConnect.yourPhones')}</h2>
        <section className={settingsUi.group}>
          {paired.length === 0 && (
            <div className={settingsUi.controlRow}>
              <span className={settingsUi.rowIcon}>
                <Smartphone size={18} />
              </span>
              <span className={settingsUi.rowText}>
                <span>{t('settingsConnect.noPhonesPaired')}</span>
                <span className={settingsUi.rowDetail}>{t('settingsConnect.noPhonesDetail')}</span>
              </span>
            </div>
          )}
          {paired.map((d) => (
            <PhoneRow key={d.id} device={d} />
          ))}
        </section>

        {found.length > 0 && (
          <>
            <h2 className={settingsUi.sectionHeader}>{t('settingsConnect.phonesOnNetwork')}</h2>
            <section className={settingsUi.group}>
              {found.map((d) => (
                <div key={d.id} className={settingsUi.controlRow}>
                  <span className={settingsUi.rowIcon}>
                    <Smartphone size={18} />
                  </span>
                  <span className={settingsUi.rowText}>
                    <span>{d.name}</span>
                    {snapshot?.pairing?.deviceId === d.id && snapshot.pairing.code ? (
                      <span className={settingsUi.rowDetail}>
                        {t('settingsConnect.codePrefix')} <b className="font-mono text-primary">{snapshot.pairing.code}</b>
                        {t('settingsConnect.codeAccept')}
                      </span>
                    ) : (
                      <span className={settingsUi.rowDetail}>{t('settingsConnect.androidClient')}</span>
                    )}
                  </span>
                  <button className={settingsUi.primaryButton} onClick={() => void pairWith(d.id)}>
                    {t('devices.pair')}
                  </button>
                </div>
              ))}
            </section>
          </>
        )}
        <p className={settingsUi.footer}>{t('settingsConnect.footer')}</p>
      </div>
    </div>
  );
}

function PhoneRow({ device }: { device: ConnectDevice }) {
  const t = useT();
  const addons = device.addons ?? [];
  return (
    <div className="border-b border-white/8 last:border-b-0">
      <div className={settingsUi.controlRow}>
        <span className={settingsUi.rowIcon}>
          <Smartphone size={18} />
        </span>
        <span className={settingsUi.rowText}>
          <span>{device.name}</span>
          <span className={settingsUi.rowDetail}>
            {device.connected
              ? device.state?.active && device.state.track
                ? t('devices.playingTrack', { title: device.state.track.title })
                : t('settingsConnect.connected')
              : t('settingsConnect.notOnNetwork')}
          </span>
        </span>
        <button className={settingsUi.secondaryButton} onClick={() => void forgetDevice(device.id)}>
          {t('settingsConnect.forget')}
        </button>
      </div>
      {addons.length > 0 && (
        <div className="px-4 pb-3">
          <div className="mb-1 type-footnote text-secondary">{t('settingsConnect.addonsOnDevice', { name: device.name })}</div>
          {addons.map((addon) => (
            <AddonRow key={addon.url} addon={addon} />
          ))}
        </div>
      )}
    </div>
  );
}

function AddonRow({ addon }: { addon: ConnectAddon }) {
  const t = useT();
  const here = hasAddon(addon.url);
  const phoneOnly = addon.kind === 'module';
  return (
    <div className="flex items-center gap-2 py-1">
      <span className="min-w-0 flex-1 truncate type-callout text-primary">{addon.name}</span>
      {phoneOnly ? (
        <span className="type-footnote text-tertiary">{t('settingsConnect.phoneOnly')}</span>
      ) : here ? (
        <span className="type-footnote text-secondary">{t('settingsConnect.added')}</span>
      ) : (
        <button className={settingsUi.inlineButton} onClick={() => void installAddon(addon)}>
          <Plus size={12} className="inline" /> {t('settingsAddons.addButton')}
        </button>
      )}
    </div>
  );
}
