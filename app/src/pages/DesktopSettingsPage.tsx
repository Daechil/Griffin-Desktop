import { FlaskConical, Monitor } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { desktop, useDesktopSettings, useSetDesktopSettings } from '@/desktop';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/** Desktop app window and tray/menu bar behaviour. */
export default function DesktopSettingsPage() {
  const t = useT();
  const settings = useDesktopSettings();
  const set = useSetDesktopSettings();
  const mac = desktop?.platform === 'darwin';

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.desktopTitle')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <Toggle
            label={mac ? t('settingsDesktop.keepInMenuBar') : t('settingsDesktop.keepInTray')}
            detail={mac ? t('settingsDesktop.keepInMenuBarDetail') : t('settingsDesktop.keepInTrayDetail')}
            icon={<Monitor size={18} />}
            checked={settings.data?.closeToTray ?? true}
            onChange={(on) => set.mutate({ closeToTray: on })}
          />
          {/* GRIFFIN: beta update channel toggle for Daechil/Griffin-Desktop prereleases. */}
          <Toggle
            label={t('settingsDesktop.betaUpdatesLabel')}
            detail={t('settingsDesktop.betaUpdatesDetail')}
            icon={<FlaskConical size={18} />}
            checked={settings.data?.betaUpdates ?? false}
            onChange={(on) => {
              set.mutate(
                { betaUpdates: on },
                { onSuccess: () => void desktop?.updates?.check() },
              );
            }}
          />
        </section>
      </div>
    </div>
  );
}
