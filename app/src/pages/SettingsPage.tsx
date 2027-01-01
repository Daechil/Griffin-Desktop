import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { ChevronRight, CircleHelp, Download, Laptop, Monitor, Palette, PlayCircle, Puzzle, Search, User, Users, Video, X } from 'lucide-react';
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
  // GRIFFIN: the names on screen, then the ones they replaced, so a setting is found by either.
  // The second list is kept in step with shared/src/griffin/terminologyMap.json by SettingsPage.search.test.tsx.
  const accountMatch =
    match('Accounts', 'Account & Integrations', '계정', '계정 및 연동', '로그인', 'Sign in', 'YouTube Music', 'Spotify', 'Discord') ||
    match('보관함', 'Library', '재생목록', 'Playlist', '재생 기록', 'History', '좋아요', 'Like', '아티스트 사진') ||
    match('라이브러리', '플레이리스트', '최근 재생', 'Recently played', '즐겨찾기', 'Favorite'); // GRIFFIN: old words
  const listenTogetherMatch =
    match('Listen Together', '함께 듣기', '방', '방 코드', '방장', 'Party code', 'Host', '초대 링크', 'Invite') ||
    match('파티', '파티 코드', '호스트'); // GRIFFIN: old words
  const addonsMatch =
    config.desktop &&
    (match('Music sources', '음원 소스', 'Addons', 'Sources', '애드온', '무손실', 'Lossless', 'Tidal', 'Qobuz') ||
      match('음질 업그레이드', 'Upgrade quality', '처음부터 고음질로 시작하기', 'Start in best quality') ||
      match('내장 무손실 음원', '품질 향상', '소스 직접 스트리밍', 'Direct Source Stream')); // GRIFFIN: old words
  const desktopMatch =
    config.desktop &&
    (match('Desktop', 'Tray', 'Menu Bar', '데스크톱', '트레이', '메뉴 막대', '베타', '업데이트', 'Updates', '새 기능', 'What’s new') ||
      match('단축키', '키보드', 'Shortcuts', 'Keyboard') ||
      match('새로 바뀐 점')); // GRIFFIN: old words
  const playbackMatch =
    match('Playback', '재생', 'AutoPlay', '자동 재생', 'Crossfade', '크로스페이드', 'AutoMix') ||
    match('다음 곡 목록', 'Up Next', '볼륨', 'Volume', '음량 고르게', '취침 타이머', 'Sleep timer', '가사 시간 맞추기', '가사 싱크 정보 표시') ||
    match('대기열', 'Queue', '다음 재생', '음량 정규화', '수면 타이머', '가사 오프셋') || // GRIFFIN: old words
    (config.desktop && match('Bit-Perfect', 'Bit Perfect', 'DAC', 'WASAPI', '출력 기기', '출력 장치')); // GRIFFIN: old words
  const downloadsMatch = match('Downloads', '다운로드', '오프라인', '음질', 'Audio quality', '오디오 품질'); // GRIFFIN: old words
  const contentMatch =
    match('Content Preference', '콘텐츠 환경설정', '음악 전용', '곡', 'Song', '동영상으로 전환', '뮤직비디오', 'Video') ||
    match('비디오로 변환', '트랙', '영상'); // GRIFFIN: old words
  const appearanceMatch =
    match('Appearance', '화면과 모양', '테마', 'Theme', '언어', 'Language', '커버', '움직이는 커버', 'Animated cover art', '화질', '아티스트 사인', 'Artist signatures') ||
    match('가사', 'Lyrics', '가사와 AI 번역', 'Lyrics & AI translation', '가사 소스', 'Lyrics sources', '글자마다 따라가는 가사 먼저 찾기', '발음', '후리가나') ||
    match('AI 번역', 'AI translation', 'AI 제공자', 'Claude', 'Gemini', 'Anthropic', 'API 키', 'API key', '가사 자동 번역', '무료 등급', 'Free tier', '월 한도', 'Monthly limit') ||
    match('노래 해석', 'Song meaning', '노래방', '보컬 소리 줄이기', 'Karaoke') ||
    match('화면 및 모양', '아트워크', '움직이는 앨범 아트', '아티스트 서명', '가사 제공처', '음절 단위 타이밍 우선') || // GRIFFIN: old words
    match('가사에 AI 사용', '외국어 곡 자동 번역', '무료 티어', '월간', '예산', '곡 해설', '따라 부르기', '노래방 모드'); // GRIFFIN: old words
  const generalMatch =
    addonsMatch || desktopMatch || playbackMatch || downloadsMatch || contentMatch || appearanceMatch;
  const connectMatch =
    config.desktop &&
    (match('Connect to Phone', '휴대폰 연결', '휴대폰과 PC 연결', 'PC 연결', '기기', 'Devices', '페어링', 'Pair') || match('장치')); // GRIFFIN: old words
  // GRIFFIN: help and tips, in the desktop app
  const helpMatch =
    config.desktop &&
    match('Help & tips', '도움말과 안내', 'Guide', '가이드', 'Tutorial', '튜토리얼', '처음 안내', '화면 안내', 'Shortcuts', '단축키', '새 기능 보기', "What's new");
  const anyMatch = accountMatch || listenTogetherMatch || connectMatch || generalMatch || helpMatch;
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

        {/* GRIFFIN: help and tips */}
        {helpMatch && (
          <Card>
            <LinkRow to="/settings/help" icon={<CircleHelp size={20} />} title={t('help.title')} value={t('help.sub')} />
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
