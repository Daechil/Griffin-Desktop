import { ChevronRight } from 'lucide-react';
import { useState, type ComponentType } from 'react';
import { FaChrome, FaFirefoxBrowser } from 'react-icons/fa';
import { SiDiscord, SiSpotify, SiYoutubemusic } from 'react-icons/si';
import type { Capability } from '@bitchord/shared/bridge';
import { PageHeader } from '@/components/PageHeader';
import { config } from '@/config';
import { useExtension, type ExtensionStatus } from '@/extension/useExtension';
import { downloadUrl, useExtensionUpdate, usePublishedExtension, type PublishedExtension } from '@/extension/useExtensionUpdate';
import { useYtAuth, type YtAuthStatus } from '@/extension/useYtAuth';
import { PrefetchLink } from '@/components/PrefetchLink';
// GRIFFIN: i18n
import { t as i18nT, useT, type I18nKey } from '@/i18n';
import { DiscordIntegration, SpotifyIntegration } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

type Browser = 'chrome' | 'firefox';

interface Download {
  browser: Browser;
  title: string;
  detail: string;
  href: string;
  Icon: ComponentType<{ size?: number; className?: string }>;
  steps: string[];
  updateSteps: string[];
}

/**
 * The two builds, as published (extension.json): the zip and the folder in it
 * carry the version. Before that file has loaded, the configured URLs and
 * unversioned names stand in.
 */
function downloadsFor(published: PublishedExtension | null): Download[] {
  const folder = (browser: Browser) => `bitchord-extension-${browser}${published ? ` (${published.version})` : ''}`;
  return [
    {
      browser: 'chrome',
      title: i18nT('ext.downloadChrome'),
      detail: i18nT('ext.downloadChromeDetail'),
      href: published ? downloadUrl(published.files.chrome) : config.extensionChromeUrl,
      Icon: FaChrome,
      steps: [
        i18nT('ext.chromeStep1', { folder: folder('chrome') }),
        i18nT('ext.chromeStep2'),
        i18nT('ext.chromeStep3'),
        i18nT('ext.chromeStep4'),
      ],
      updateSteps: [
        i18nT('ext.chromeUpdate1', { folder: folder('chrome') }),
        i18nT('ext.chromeUpdate2'),
        i18nT('ext.chromeUpdate3'),
      ],
    },
    {
      browser: 'firefox',
      title: i18nT('ext.downloadFirefox'),
      detail: i18nT('ext.downloadFirefoxDetail'),
      href: published ? downloadUrl(published.files.firefox) : config.extensionFirefoxUrl,
      Icon: FaFirefoxBrowser,
      steps: [
        i18nT('ext.firefoxStep1', { folder: folder('firefox') }),
        i18nT('ext.firefoxStep2'),
        i18nT('ext.firefoxStep3'),
        i18nT('ext.firefoxStep4'),
      ],
      updateSteps: [
        i18nT('ext.firefoxUpdate1', { folder: folder('firefox') }),
        i18nT('ext.firefoxUpdate2'),
        i18nT('ext.firefoxUpdate3'),
      ],
    },
  ];
}

/** The browser this page is open in, to put its download first. */
const currentBrowser: Browser = /firefox/i.test(navigator.userAgent) ? 'firefox' : 'chrome';

interface Integration {
  name: string;
  Icon: ComponentType<{ size?: number; className?: string }>;
  color: string;
  capability: Capability;
  /** What the row says when the extension serves this integration. */
  readyKey: I18nKey;
}

const INTEGRATIONS: Integration[] = [
  { name: 'YouTube Music', Icon: SiYoutubemusic, color: '#ff0033', capability: 'yt', readyKey: 'ext.ytReadySignedOut' },
  { name: 'Spotify', Icon: SiSpotify, color: '#1ed760', capability: 'spotify', readyKey: 'settingsAccount.notConnected' },
  { name: 'Discord', Icon: SiDiscord, color: '#5865f2', capability: 'discord', readyKey: 'common.off' },
];

/** YouTube Music's row: who requests act as, once the extension reports it. */
function youtubeStatus(auth: YtAuthStatus): string | null {
  if (auth.state !== 'ready') return null;
  const { browserSignedIn, connected, active } = auth.auth;
  if (!browserSignedIn) return i18nT('ext.ytReadySignedOut');
  if (!connected) return i18nT('settingsAccount.disconnected');
  return active ? i18nT('settingsIntegration.spotifySignedInAs', { name: active.name }) : i18nT('ext.ytSignedInNoAccount');
}

/** One integration's state, honest about what this extension version can do. */
function integrationStatus(status: ExtensionStatus, integration: Integration, auth: YtAuthStatus): string {
  if (status.state === 'checking') return i18nT('settingsAccount.checking');
  if (status.state === 'missing') return i18nT('settingsAccount.needsExtension');
  if (!status.extension.info.capabilities.includes(integration.capability)) return i18nT('settingsIntegration.spotifyUnavailable');
  return (integration.capability === 'yt' && youtubeStatus(auth)) || i18nT(integration.readyKey);
}

export default function ExtensionPage() {
  const t = useT();
  const status = useExtension();
  const update = useExtensionUpdate();
  const DOWNLOADS = downloadsFor(usePublishedExtension());
  const auth = useYtAuth();
  const [chosen, setChosen] = useState<Browser | null>(null);
  const [updating, setUpdating] = useState(false);
  const downloads = [...DOWNLOADS].sort((a, b) => Number(b.browser === currentBrowser) - Number(a.browser === currentBrowser));
  const installedBrowser: Browser | null =
    status.state === 'present' ? (status.extension.info.browser === 'firefox' ? 'firefox' : 'chrome') : null;
  const forUpdate = DOWNLOADS.find((d) => d.browser === (installedBrowser ?? currentBrowser))!;
  const steps = DOWNLOADS.find((d) => d.browser === chosen)?.steps;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('nav.extension')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group} aria-live="polite">
          <div className={settingsUi.row}>
            <span>{t('settingsPlayback.statusLabel')}</span>
            <span className={settingsUi.value}>
              {status.state === 'checking' && t('settingsAccount.checking')}
              {status.state === 'missing' && t('settingsAccount.notInstalled')}
              {status.state === 'present' && (
                <>
                  <span className={settingsUi.dot} aria-hidden="true" />
                  {t('ext.installedVersion', { version: status.extension.info.version })}
                </>
              )}
            </span>
          </div>
          {update.state !== 'unknown' && (
            <div className={settingsUi.row}>
              <span>{t('ext.latest')}</span>
              <span className={settingsUi.value}>
                v{update.latest.version}
                {update.state === 'current' && t('ext.upToDate')}
              </span>
            </div>
          )}
          {status.state === 'present' && (
            <div className={settingsUi.row}>
              <span>{t('ext.connection')}</span>
              <span className={settingsUi.value}>
                {status.extension.bridge.transport === 'external' ? t('settingsPlayback.direct') : t('ext.pageRelay')} ·{' '}
                {status.extension.info.browser === 'firefox' ? 'Firefox' : 'Chromium'}
              </span>
            </div>
          )}
        </section>
        {update.state === 'available' && (
          <>
            <a
              className={`${settingsUi.group} ${settingsUi.download} mt-3`}
              href={forUpdate.href}
              download
              onClick={() => setUpdating(true)}
            >
              <span className={settingsUi.updateDot} aria-hidden="true" />
              <span className={settingsUi.downloadText}>
                <span className={settingsUi.downloadTitle}>{t('ext.updateTo', { version: update.latest.version })}</span>
                <span className={settingsUi.downloadDetail}>
                  {t('ext.updateDetail', {
                    installed: update.installed,
                    browser: forUpdate.browser === 'firefox' ? 'Firefox' : 'Chrome',
                  })}
                </span>
              </span>
              <ChevronRight size={16} strokeWidth={2.4} className={settingsUi.chevron} />
            </a>
            {updating && (
              <ol className={settingsUi.steps}>
                {forUpdate.updateSteps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            )}
          </>
        )}
        <p className={settingsUi.footer}>{t('ext.aboutFooter')}</p>

        <h2 className={settingsUi.sectionHeader}>{t('ext.getHeader')}</h2>
        <section className={settingsUi.group}>
          {downloads.map(({ browser, title, detail, href, Icon }) => (
            <a
              key={browser}
              className={settingsUi.download}
              href={href}
              download
              onClick={() => setChosen(browser)}
            >
              <Icon size={28} className="text-primary" />
              <span className={settingsUi.downloadText}>
                <span className={settingsUi.downloadTitle}>{title}</span>
                <span className={settingsUi.downloadDetail}>
                  {detail}
                  {browser === currentBrowser && t('ext.thisBrowser')}
                </span>
              </span>
              <ChevronRight size={16} strokeWidth={2.4} className={settingsUi.chevron} />
            </a>
          ))}
        </section>
        {steps ? (
          <ol className={settingsUi.steps}>
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        ) : (
          <p className={settingsUi.footer}>{t('ext.pickBrowserFooter')}</p>
        )}

        <h2 className={settingsUi.sectionHeader}>{t('ext.integrationsHeader')}</h2>
        <section className={settingsUi.group}>
          {INTEGRATIONS.map((integration) => (
            <div key={integration.name} className={settingsUi.integration}>
              <span className={settingsUi.integrationIcon} style={{ backgroundColor: integration.color }}>
                <integration.Icon size={15} />
              </span>
              <span className={settingsUi.integrationName}>{integration.name}</span>
              {status.state === 'present' && integration.capability === 'spotify' ? (
                <SpotifyIntegration />
              ) : status.state === 'present' && integration.capability === 'discord' ? (
                <DiscordIntegration />
              ) : (
                <span className={settingsUi.value}>{integrationStatus(status, integration, auth)}</span>
              )}
            </div>
          ))}
        </section>
        {auth.state === 'ready' && auth.auth.problem && (
          <p className={settingsUi.footer}>YouTube Music: {auth.auth.problem}.</p>
        )}
        <p className={settingsUi.footer}>{t('ext.privacyFooter')}</p>
        <p className={settingsUi.footer}>
          {t('ext.settingsFooterPrefix')}
          <PrefetchLink to="/settings" className={settingsUi.inlineLink}>
            {t('nav.settings')}
          </PrefetchLink>
          {t('ext.settingsFooterSuffix')}
        </p>
      </div>
    </div>
  );
}
