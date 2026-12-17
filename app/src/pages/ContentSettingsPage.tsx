import { Music } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { usePlayer } from '@/state/player';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/** Content preference: music-only playback. */
export default function ContentSettingsPage() {
  const t = useT();
  const preferMusicOnly = usePlayer((s) => s.preferMusicOnly);
  const setPreferMusicOnly = usePlayer.getState().setPreferMusicOnly;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.contentTitle')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <Toggle
            label={t('settingsContent.preferMusicOnlyLabel')}
            detail={t('settingsContent.preferMusicOnlyDetail')}
            icon={<Music size={18} />}
            checked={preferMusicOnly}
            onChange={setPreferMusicOnly}
          />
        </section>
      </div>
    </div>
  );
}
