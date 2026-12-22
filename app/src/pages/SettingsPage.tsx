import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { ChevronRight, Download, Laptop, Monitor, Palette, PlayCircle, Puzzle, Search, User, Users, Video, X } from 'lucide-react';
import { ensureAddonsLoaded, useAddons } from '@/addons/store';
import { config } from '@/config';
import { desktop } from '@/desktop';
import { PageHeader } from '@/components/PageHeader';
import { PrefetchLink } from '@/components/PrefetchLink';
import { useParty } from '@/party/useParty';
import { useConnect } from '@/connect/session';
import { useSoftwareUpdate } from '@/shell/softwareUpdate';
import { getColophonLinkLabel, getColophonNotice, GRIFFIN_COLOPHON_LINKS, GRIFFIN_COLOPHON_TITLE } from '@/griffin/colophon';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { settingsUi } from './settingsStyles';

export function Glyph({ Icon, color, ink }: { Icon: ComponentType<{ size?: number }>; color: string; ink?: string }) {
  return (
    <span className={settingsUi.integrationIcon} style={{ backgroundColor: color, ...(ink && { color: ink }) }}>
      <Icon size={15} />
    </span>
  );
}

export function LinkRow({ to, icon, title, value }: { to: string; icon?: ReactNode; title: string; value?: string | null }) {
  return (
    <PrefetchLink to={to} className={`${icon ? settingsUi.integration : settingsUi.integrationPlain} ${settingsUi.linkRow}`}>
      {icon}
      <span className={settingsUi.integrationName}>{title}</span>
      <span className={settingsUi.value}>
        {value}
        <ChevronRight size={16} />
      </span>
    </PrefetchLink>
  );
}

/** A grouped card of navigation rows. */
function Card({ children, className = 'mb-4' }: { children: ReactNode; className?: string }) {
  return <section className={`${settingsUi.group} ${className}`.trim()}>{children}</section>;
}

/** Settings -> Addons, with how many are on. */
function AddonsLinkRow() {
  const t = useT();
  const sources = useAddons((s) => s.sources);
  const loaded = useAddons((s) => s.loaded);
  useEffect(() => void ensureAddonsLoaded(), []);
  const on = sources.filter((s) => s.enabled).length;
  const value = !loaded
    ? null
    : sources.length === 0
      ? t('common.none')
      : on === 1
        ? t('settings.addonsCountOne')
        : t('settings.addonsCount', { count: on });
  return <LinkRow to="/settings/addons" icon={<Puzzle size={20} />} title={t('settings.addonsTitle')} value={value} />;
}

/** Settings -> Connect to Phone, under Listen Together as on the phone. */
function ConnectLinkRow() {
  const t = useT();
  const snapshot = useConnect((s) => s.snapshot);
  const connected = snapshot?.devices.filter((d) => d.connected) ?? [];
  const value = !snapshot?.enabled
    ? t('common.off')
    : connected.length
      ? t('settings.connectConnectedTo', { names: connected.map((d) => d.name).join(', ') })
      : t('settings.connectSub');
  return <LinkRow to="/settings/connect" icon={<Laptop size={20} />} title={t('settings.connectTitle')} value={value} />;
}

// GRIFFIN: use Griffin colophon links and GPLv3 / modified-from-BitChord-PC notice.
const COLOPHON_LINKS = GRIFFIN_COLOPHON_LINKS;

/** Main settings page, mirroring the Android SettingsSheet layout. */
export default function SettingsPage() {
  const t = useT();
  const party = useParty();
  // GRIFFIN: the installed version, so a beta can be told apart from the UI.
  const version = useSoftwareUpdate()?.currentVersion;
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const match = (...terms: string[]) => !q || terms.some((term) => term.toLowerCase().includes(q));
  const accountMatch = match('Accounts', 'Account & Integrations', '계정', '계정 및 연동', 'YouTube Music', 'Spotify', 'Discord');
  const listenTogetherMatch = match('Listen Together', '함께 듣기');
  const addonsMatch = config.desktop && match('Addons', 'Sources', '애드온', '무손실', 'Tidal', 'Qobuz');
  const desktopMatch = config.desktop && match('Desktop', 'Tray', 'Menu Bar', '데스크톱', '트레이', '메뉴 막대', '베타');
  const playbackMatch =
    match('Playback', '재생', 'AutoPlay', '자동 재생', 'Crossfade', '크로스페이드', 'AutoMix') ||
    (config.desktop && match('Bit-Perfect', 'Bit Perfect', 'DAC', 'WASAPI'));
  const downloadsMatch = match('Downloads', '다운로드', '오프라인');
  const contentMatch = match('Content Preference', '콘텐츠 환경설정', '음악 전용');
  const appearanceMatch = match('Appearance', '화면 및 모양', '테마', 'Theme', '언어', 'Language', '가사', 'Lyrics', '아트워크');
  const generalMatch =
    addonsMatch || desktopMatch || playbackMatch || downloadsMatch || contentMatch || appearanceMatch;
  const connectMatch = config.desktop && match('Connect to Phone', '휴대폰 연결');
  const anyMatch = accountMatch || listenTogetherMatch || connectMatch || generalMatch;
  const desktopDetail = desktop?.platform === 'darwin' ? t('settings.desktopMenuBar') : t('settings.desktopSystemTray');

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.title')} />
      <div className={settingsUi.body}>
        <div className="relative mb-3">
          <form className="relative flex items-center" role="search" onSubmit={(e) => e.preventDefault()}>
            <Search size={15} strokeWidth={2.4} className="pointer-events-none absolute left-2.5 text-secondary" aria-hidden="true" />
            <input
              className="h-[38px] w-full rounded-pill border border-search-border bg-page pt-1.5 pr-[30px] pb-[5px] pl-7 type-body text-primary placeholder:text-tertiary [&::-webkit-search-cancel-button]:hidden"
              type="search"
              value={query}
              placeholder={t('settings.searchPlaceholder')}
              aria-label={t('settings.searchPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />
            {query && (
              <button
                type="button"
                className="absolute right-[9px] grid size-4 place-items-center rounded-full bg-tertiary text-page"
                aria-label={t('common.clear')}
                onClick={() => setQuery('')}
              >
                <X size={12} strokeWidth={3} />
              </button>
            )}
          </form>
        </div>

        {/* Accounts */}
        {(accountMatch || listenTogetherMatch || connectMatch) && (
          <>
            <h2 className={settingsUi.sectionHeaderFirst}>{t('settings.accountsHeader')}</h2>
            <Card>
              {accountMatch && (
                <LinkRow
                  to="/settings/account"
                  icon={<User size={20} />}
                  title={t('settings.accountIntegrations')}
                  value={t('settings.accountIntegrationsSub')}
                />
              )}
              {listenTogetherMatch && (
                <LinkRow
                  to="/settings/listen-together"
                  icon={<Users size={20} />}
                  title={t('settings.listenTogether')}
                  value={party.code ? t('settings.listenTogetherInParty', { code: party.code }) : t('settings.listenTogetherSub')}
                />
              )}
              {connectMatch && <ConnectLinkRow />}
            </Card>
          </>
        )}

        {/* General settings */}
        {generalMatch && (
          <Card>
            {addonsMatch && <AddonsLinkRow />}
            {downloadsMatch && (
              <LinkRow to="/settings/downloads" icon={<Download size={20} />} title={t('nav.downloads')} value={t('settings.downloadsSub')} />
            )}
            {playbackMatch && (
              <LinkRow to="/settings/playback" icon={<PlayCircle size={20} />} title={t('settings.playbackTitle')} value={t('settings.playbackSub')} />
            )}
            {contentMatch && (
              <LinkRow to="/settings/content" icon={<Video size={20} />} title={t('settings.contentTitle')} value={t('settings.contentSub')} />
            )}
            {appearanceMatch && (
              <LinkRow to="/settings/appearance" icon={<Palette size={20} />} title={t('settings.appearanceTitle')} value={t('settings.appearanceSub')} />
            )}
            {desktopMatch && (
              <LinkRow to="/settings/desktop" icon={<Monitor size={20} />} title={t('settings.desktopTitle')} value={desktopDetail} />
            )}
          </Card>
        )}

        {q && !anyMatch && (
          <p className="py-10 text-center type-body text-secondary">{t('settings.noMatch', { query: query.trim() })}</p>
        )}

        {!q && (
          <footer className="mt-6 mb-2 text-center type-caption-1 leading-[18px] text-secondary">
            <p className="flex flex-wrap items-center justify-center gap-x-2">
              <span>{GRIFFIN_COLOPHON_TITLE}</span>
              {COLOPHON_LINKS.map((link) => {
                const label = getColophonLinkLabel(link);
                return (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-key underline"
                    onClick={(e) => {
                      if (desktop?.openExternal) {
                        e.preventDefault();
                        desktop.openExternal(link.href);
                      }
                    }}
                  >
                    {label}
                  </a>
                );
              })}
            </p>
            <p>{getColophonNotice()}</p>
            {version && <p>{t('settings.version', { version })}</p>}
          </footer>
        )}
      </div>
    </div>
  );
}
