import { lazy, Suspense, useEffect, useState } from 'react';
import { AudioLines, ChevronRight, Gauge, Globe, Layers, Link2, Palette, PenTool, Quote, ShieldCheck } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { config } from '@/config';
import { PageHeader } from '@/components/PageHeader';
import { useAppleSettings, type MotionQuality } from '@/data/apple/motionArt';
import {
  checkSignatureHealth,
  isValidSignatureApiUrl,
  normalizeSignatureApiUrl,
  useArtistSignatureSettings,
} from '@/data/artistSignature';
import { useExtension } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { useLyricsSettings } from '@/lyrics/settings';
// GRIFFIN: i18n + language switcher
import { useLocale, useT, type Locale } from '@/i18n';
import { AppleMusicToggles, LyricSourcesAccess, Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';
import { useUi, type FullScreenTheme, type ThemePreference } from '@/state/ui';

const LyricsSettings = lazy(() => import('@/shell/LyricsSettings').then((m) => ({ default: m.LyricsSettings })));

function SegmentedPills<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex flex-none items-center gap-0.5 rounded-pill bg-quaternary p-[3px]"
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(option.value)}
            className={`rounded-pill px-3 py-1 type-callout-emphasized transition-[background-color,color,box-shadow] duration-150 ${
              active
                ? 'bg-page text-primary shadow-[0_1px_4px_rgb(0_0_0/0.22)]'
                : 'text-secondary hover:text-primary'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** Artist Signatures toggle + inline API URL editor mirroring Android's SignatureApiEditor. */
function ArtistSignatureSettings() {
  const t = useT();
  const { enabled, apiUrl, setEnabled, setApiUrl } = useArtistSignatureSettings();
  const [draft, setDraft] = useState(apiUrl);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    setDraft(apiUrl);
  }, [apiUrl]);

  const verify = async (saveOnSuccess: boolean) => {
    const normalized = normalizeSignatureApiUrl(draft);
    if (!isValidSignatureApiUrl(normalized)) {
      setStatus({ text: t('settingsAppearance.signatureInvalidUrl'), ok: false });
      return;
    }
    setBusy(true);
    setStatus(null);
    const ok = await checkSignatureHealth(normalized);
    setBusy(false);
    setStatus({
      text: ok ? t('settingsAppearance.signatureConnected') : t('settingsAppearance.signatureUnreachable'),
      ok,
    });
    if (ok && saveOnSuccess) {
      setApiUrl(normalized);
      void queryClient.invalidateQueries({ queryKey: ['artist-signature'] });
    }
  };

  const removeUrl = () => {
    setApiUrl('');
    setDraft('');
    setStatus(null);
    void queryClient.invalidateQueries({ queryKey: ['artist-signature'] });
  };

  return (
    <>
      <Toggle
        label={t('settingsAppearance.signatureLabel')}
        detail={t('settingsAppearance.signatureDetail')}
        icon={<PenTool size={18} />}
        checked={enabled}
        onChange={setEnabled}
      />
      {enabled && (
        <div className="relative flex flex-col items-stretch gap-2 px-4 py-[11px] hairline-[16px]">
          <div className="flex items-center gap-2">
            <span className={settingsUi.rowIcon} aria-hidden="true"><Link2 size={18} /></span>
            <input
              type="url"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setStatus(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy && draft.trim()) void verify(true);
              }}
              placeholder="https://signatures.example.com"
              aria-label={t('settingsAppearance.signatureUrlAria')}
              className={settingsUi.inputWide}
            />
            <div className="flex flex-none items-center gap-2">
              <button
                type="button"
                disabled={busy || !draft.trim()}
                onClick={() => void verify(false)}
                className={settingsUi.secondaryButton}
              >
                {busy ? t('common.testing') : t('common.test')}
              </button>
              <button
                type="button"
                disabled={busy || !draft.trim()}
                onClick={() => void verify(true)}
                className={settingsUi.primaryButton}
              >
                {t('common.save')}
              </button>
              {apiUrl && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={removeUrl}
                  className={`${settingsUi.secondaryButton} text-destructive!`}
                >
                  {t('common.remove')}
                </button>
              )}
            </div>
          </div>
          {status && (
            <p className={`pl-8 type-callout ${status.ok ? 'text-green' : 'text-destructive'}`}>
              {status.text}
            </p>
          )}
        </div>
      )}
    </>
  );
}

/** Appearance: theme, language, artwork and lyric sources. */
export default function AppearanceSettingsPage() {
  const t = useT();
  const locale = useLocale((s) => s.locale);
  const setLocale = useLocale((s) => s.setLocale);
  const extension = useExtension();
  const present = extension.state === 'present';
  // GRIFFIN: `?lyrics=ai` opens the lyrics window at its AI section (guide, help page).
  const [params, setParams] = useSearchParams();
  const toAi = params.get('lyrics') === 'ai';
  const [lyrics, setLyrics] = useState(toAi);
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const fullScreenTheme = useUi((s) => s.fullScreenTheme);
  const setFullScreenTheme = useUi((s) => s.setFullScreenTheme);
  const motion = useAppleSettings((s) => s.motion);
  const motionQuality = useAppleSettings((s) => s.motionQuality);
  const setMotionQuality = useAppleSettings((s) => s.setMotionQuality);
  const { preferSyllables, setPreferSyllables } = useLyricsSettings();

  const themeOptions: { value: ThemePreference; label: string }[] = [
    { value: 'dark', label: t('settingsAppearance.themeDark') },
    { value: 'system', label: t('settingsAppearance.themeSystem') },
    { value: 'light', label: t('settingsAppearance.themeLight') },
  ];

  const languageOptions: { value: Locale; label: string }[] = [
    { value: 'ko', label: t('common.languageKo') },
    { value: 'en', label: t('common.languageEn') },
  ];

  const fullScreenThemeOptions: { value: FullScreenTheme; label: string }[] = [
    { value: 'simple', label: t('settingsAppearance.fullScreenSimple') },
    { value: 'glassy', label: t('settingsAppearance.fullScreenGlassy') },
  ];

  const motionQualityOptions: { value: MotionQuality; label: string }[] = [
    { value: 'auto', label: t('settingsAppearance.qualityAuto') },
    { value: 'high', label: t('settingsAppearance.qualityHigh') },
    { value: 'low', label: t('settingsAppearance.qualityLow') },
  ];

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.appearanceTitle')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          {/* GRIFFIN: Korean / English UI language switcher synced to Electron main */}
          <div className={`${settingsUi.row} gap-4`}>
            <span className={settingsUi.rowIcon} aria-hidden="true"><Globe size={18} /></span>
            <span className={settingsUi.rowText}>
              <span>{t('settingsAppearance.language')}</span>
              <span className={settingsUi.rowDetail}>{t('settingsAppearance.languageDetail')}</span>
            </span>
            <SegmentedPills
              label={t('settingsAppearance.language')}
              value={locale}
              options={languageOptions}
              onChange={setLocale}
            />
          </div>
          <div className={`${settingsUi.row} gap-4`}>
            <span className={settingsUi.rowIcon} aria-hidden="true"><Palette size={18} /></span>
            <span className={settingsUi.rowLabel}>{t('settingsAppearance.theme')}</span>
            <SegmentedPills label={t('settingsAppearance.theme')} value={theme} options={themeOptions} onChange={setTheme} />
          </div>
        </section>

        <section className={`${settingsUi.group} mt-3`}>
          <AppleMusicToggles />
          {motion && (
            <div className={`${settingsUi.row} gap-4`}>
              <span className={settingsUi.rowIcon} aria-hidden="true"><Gauge size={18} /></span>
              <span className={settingsUi.rowText}>
                <span>{t('settingsAppearance.motionQuality')}</span>
                <span className={settingsUi.rowDetail}>{t('settingsAppearance.motionQualityDetail')}</span>
              </span>
              <SegmentedPills
                label={t('settingsAppearance.motionQuality')}
                value={motionQuality}
                options={motionQualityOptions}
                onChange={setMotionQuality}
              />
            </div>
          )}
          <div className={`${settingsUi.row} gap-4`}>
            <span className={settingsUi.rowIcon} aria-hidden="true"><Layers size={18} /></span>
            <span className={settingsUi.rowLabel}>{t('settingsAppearance.fullScreenTheme')}</span>
            <SegmentedPills
              label={t('settingsAppearance.fullScreenTheme')}
              value={fullScreenTheme}
              options={fullScreenThemeOptions}
              onChange={setFullScreenTheme}
            />
          </div>
        </section>

        {!config.desktop && (
          <section className={`${settingsUi.group} mt-3`}>
            <div className={settingsUi.integration}>
              <span className={settingsUi.rowIcon} aria-hidden="true"><ShieldCheck size={18} /></span>
              <span className={settingsUi.integrationName}>{t('settingsAppearance.lyricSourcesAccess')}</span>
              {present ? <LyricSourcesAccess /> : <span className={settingsUi.value}>{t('settingsAccount.needsExtension')}</span>}
            </div>
          </section>
        )}

        <section className={`${settingsUi.group} mt-3`}>
          <ArtistSignatureSettings />
          <button
            type="button"
            className={`${settingsUi.controlRow} w-full text-start`}
            onClick={() => setLyrics(true)}
          >
            <span className={settingsUi.rowIcon} aria-hidden="true"><Quote size={18} /></span>
            <span className={settingsUi.rowText}>
              <span>{t('lyrics.sourcesTitle')}</span>
              <span className={settingsUi.rowDetail}>{t('settingsAppearance.lyricSourcesSub')}</span>
            </span>
            <ChevronRight size={16} className={settingsUi.chevron} />
          </button>
        </section>

        <section className={`${settingsUi.group} mt-3`}>
          <Toggle
            label={t('settingsAppearance.preferSyllablesLabel')}
            detail={t('settingsAppearance.preferSyllablesDetail')}
            icon={<AudioLines size={18} />}
            checked={preferSyllables}
            onChange={setPreferSyllables}
          />
        </section>
      </div>
      {lyrics && (
        <Suspense fallback={null}>
          <LyricsSettings
            startAtAi={toAi}
            onClose={() => {
              setLyrics(false);
              if (toAi) setParams({}, { replace: true });
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
