import { config } from '@/config';
import { PageHeader } from '@/components/PageHeader';
import { useDiscord } from '@/extension/useDiscord';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { DiscordIntegration, DiscordSettings } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/** Discord rich presence (DiscordScreen on the phone): the account, then how the card reads. */
export default function DiscordSettingsPage() {
  const t = useT();
  const status = useDiscord();
  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Discord" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={settingsUi.integrationPlain}>
            <span className={settingsUi.integrationName}>{t('settingsDiscord.account')}</span>
            <DiscordIntegration />
          </div>
        </section>
        {status.state === 'ready' && !status.discord.connected && (
          <p className={settingsUi.footer}>
            {config.desktop ? t('settingsDiscord.footerDesktop') : t('settingsDiscord.footerWeb')}{' '}
            {t('settingsDiscord.tosNote')}
          </p>
        )}
        {status.state === 'ready' && status.discord.connected && (
          <>
            <h2 className={settingsUi.sectionHeader}>{t('settingsDiscord.presenceHeader')}</h2>
            <DiscordSettings />
          </>
        )}
      </div>
    </div>
  );
}
