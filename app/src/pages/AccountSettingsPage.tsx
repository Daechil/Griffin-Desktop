import { SiDiscord, SiSpotify, SiYoutubemusic } from 'react-icons/si';
import { MdOutlineExtension } from 'react-icons/md';
import { History, Sparkles } from 'lucide-react';
import { config } from '@/config';
import { PageHeader } from '@/components/PageHeader';
import { useDiscord } from '@/extension/useDiscord';
import { useExtension } from '@/extension/useExtension';
import { useYtAuth } from '@/extension/useYtAuth';
import { useHistorySettings } from '@/playback/historyReporting';
import { useYoutubePremium } from '@/playback/youtube/premium';
import { useSignedIn } from '@/data/music/queries';
// GRIFFIN: i18n
import { t as i18nT, useT } from '@/i18n';
import { Glyph, LinkRow } from './SettingsPage';
import { CanvasToggle, SpotifyIntegration, Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

function youtubeText(auth: ReturnType<typeof useYtAuth>): string {
  if (auth.state === 'checking') return i18nT('settingsAccount.checking');
  if (auth.state === 'unavailable') return i18nT('settingsAccount.needsExtension');
  const { browserSignedIn, connected, active } = auth.auth;
  if (!browserSignedIn) return i18nT('settingsAccount.notSignedIn');
  if (!connected) return i18nT('settingsAccount.disconnected');
  return active ? active.name : i18nT('settingsAccount.signedIn');
}

/** Account Management (AccountScreen on the phone): integrations and account-scoped toggles. */
export default function AccountSettingsPage() {
  const t = useT();
  const extension = useExtension();
  const yt = useYtAuth();
  const discord = useDiscord();
  const shareHistory = useHistorySettings((s) => s.share);
  const setShareHistory = useHistorySettings((s) => s.setShare);
  const present = extension.state === 'present';
  const signedIn = useSignedIn();
  const premiumAudio = useYoutubePremium((s) => s.enabled);
  const setPremiumAudio = useYoutubePremium((s) => s.setEnabled);
  const discordText =
    discord.state === 'ready' && discord.discord.connected
      ? discord.discord.enabled
        ? t('common.on')
        : t('common.off')
      : discord.state === 'ready' && discord.discord.available
        ? t('settingsAccount.notConnected')
        : null;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.accountIntegrations')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={settingsUi.integration}>
            <Glyph Icon={SiYoutubemusic} color="#ffffff" ink="#ff0033" />
            <span className={settingsUi.integrationName}>YouTube Music</span>
            <span className={settingsUi.value}>{youtubeText(yt)}</span>
          </div>
          <div className={settingsUi.integration}>
            <Glyph Icon={SiSpotify} color="#1ed760" />
            <span className={settingsUi.integrationName}>Spotify</span>
            {present ? <SpotifyIntegration /> : <span className={settingsUi.value}>{t('settingsAccount.needsExtension')}</span>}
          </div>
          {present && discord.state === 'ready' && discord.discord.available && (
            <LinkRow to="/settings/discord" icon={<Glyph Icon={SiDiscord} color="#5865f2" />} title="Discord" value={discordText} />
          )}
          {!config.desktop && (
            <LinkRow
              to="/extension"
              icon={<Glyph Icon={MdOutlineExtension} color="#636366" />}
              title={t('nav.extension')}
              value={present ? `v${extension.extension.info.version}` : t('settingsAccount.notInstalled')}
            />
          )}
        </section>
        <section className={`${settingsUi.group} mt-3 empty:hidden`}>
          <Toggle
            label={t('settingsAccount.shareHistoryLabel')}
            detail={
              present && !extension.extension.info.capabilities.includes('yt.stats')
                ? t('settingsAccount.shareHistoryNeedUpdate')
                : t('settingsAccount.shareHistoryDetail')
            }
            icon={<History size={18} />}
            checked={shareHistory}
            onChange={setShareHistory}
          />
          {/* With the account because it's a claim about the account: only a signed-in Premium session is offered the higher Opus rung. */}
          {signedIn && (
            <Toggle
              label={t('settingsAccount.premiumAudioLabel')}
              detail={t('settingsAccount.premiumAudioDetail')}
              icon={<Sparkles size={18} />}
              checked={premiumAudio}
              onChange={setPremiumAudio}
            />
          )}
          <CanvasToggle />
        </section>
      </div>
    </div>
  );
}
