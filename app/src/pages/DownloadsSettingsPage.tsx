import { Download, Quote, Sparkles } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { setDownloadSettings, useDownloadSettings, type DownloadQuality } from '@/playback/download';
// GRIFFIN: i18n
import { useT, type I18nKey } from '@/i18n';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

const QUALITY_DETAIL_KEYS: Record<DownloadQuality, I18nKey> = {
  auto: 'settingsDownloads.detailAuto',
  lossless: 'settingsDownloads.detailLossless',
  high: 'settingsDownloads.detailHigh',
  standard: 'settingsDownloads.detailStandard',
};

/** Downloads: quality tier plus lyrics and animated artwork sidecar preferences. */
export default function DownloadsSettingsPage() {
  const t = useT();
  const quality = useDownloadSettings((s) => s.quality);
  const downloadLyrics = useDownloadSettings((s) => s.downloadLyrics);
  const downloadAnimatedArt = useDownloadSettings((s) => s.downloadAnimatedArt);

  const qualities: { value: DownloadQuality; label: string }[] = [
    { value: 'auto', label: t('settingsDownloads.qualityAuto') },
    { value: 'lossless', label: t('settingsDownloads.qualityLossless') },
    { value: 'high', label: t('settingsDownloads.qualityHigh') },
    { value: 'standard', label: t('settingsDownloads.qualityStandard') },
  ];

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('nav.downloads')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <label className={settingsUi.controlRow}>
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <Download size={18} />
            </span>
            <span className={settingsUi.rowText}>
              <span>{t('settingsDownloads.qualityLabel')}</span>
              <span className={settingsUi.rowDetail}>{t(QUALITY_DETAIL_KEYS[quality])}</span>
            </span>
            <Select
              label={t('settingsDownloads.qualityLabel')}
              value={quality}
              options={qualities}
              onChange={(value) => setDownloadSettings({ quality: value as DownloadQuality })}
            />
          </label>
          <Toggle
            label={t('settingsDownloads.lyricsLabel')}
            detail={t('settingsDownloads.lyricsDetail')}
            icon={<Quote size={18} />}
            checked={downloadLyrics}
            onChange={(on) => setDownloadSettings({ downloadLyrics: on })}
          />
          <Toggle
            label={t('settingsDownloads.animatedArtLabel')}
            detail={t('settingsDownloads.animatedArtDetail')}
            icon={<Sparkles size={18} />}
            checked={downloadAnimatedArt}
            onChange={(on) => setDownloadSettings({ downloadAnimatedArt: on })}
          />
        </section>
      </div>
    </div>
  );
}
