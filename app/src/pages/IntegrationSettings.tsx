import {
  DEFAULT_DISCORD_BUTTON_1,
  DEFAULT_DISCORD_BUTTON_2,
  DISCORD_APP_NAME,
  type DiscordPresenceOptions,
} from '@bitchord/shared/bridge';
import { Clapperboard, Image, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { APPLE_ORIGINS, useAppleAccess } from '@/data/apple/artistArt';
import { useAppleSettings } from '@/data/apple/motionArt';
import { useHostAccess } from '@/extension/useHostAccess';
import { LYRIC_EXTENSION_ORIGINS } from '@/lyrics/http';
import { useSpotifySettings } from '@/data/spotify/canvas';
import {
  useDiscord,
  useDiscordConnect,
  useDiscordDisconnect,
  useDiscordEnabled,
  useDiscordOptions,
  type DiscordStatus,
} from '@/extension/useDiscord';
import {
  openSpotifySignIn,
  useRefreshSpotifyAuth,
  useSetSpotifyConnected,
  useSpotifyAuth,
  type SpotifyAuthStatus,
} from '@/extension/useSpotifyAuth';
// GRIFFIN: i18n
import { t as i18nT, useT } from '@/i18n';
import { settingsUi } from './settingsStyles';
import { LiquidSwitch } from '@/components/LiquidSwitch';
import { Select } from '@/components/Select';

/** Allowed, or an Allow button that opens the extension's permission page. */
function HostAccessValue({ access, request }: ReturnType<typeof useHostAccess>) {
  const t = useT();
  const text = {
    checking: t('settingsAccount.checking'),
    unavailable: t('settingsAccount.needsExtension'),
    granted: t('settingsIntegration.allowed'),
    needed: t('settingsIntegration.notAllowed'),
  }[access];
  return (
    <span className={settingsUi.value}>
      <span>{text}</span>
      {access === 'needed' && (
        <button className={settingsUi.inlineButton} onClick={request}>
          {t('lyrics.allow')}
        </button>
      )}
    </span>
  );
}

/** The Apple Music section's access row: one grant covers artist art and animated artwork. */
export function AppleMusicIntegration() {
  return <HostAccessValue {...useAppleAccess()} />;
}

/** The Apple Music section's switches. Neither needs an Apple Music account. */
export function AppleMusicToggles() {
  const t = useT();
  const { artistArt, motion, setArtistArt, setMotion } = useAppleSettings();
  return (
    <>
      <Toggle
        label={t('settingsIntegration.artistArtLabel')}
        detail={t('settingsIntegration.artistArtDetail')}
        icon={<Image size={18} />}
        checked={artistArt}
        onChange={setArtistArt}
      />
      <Toggle
        label={t('settingsIntegration.animatedArtLabel')}
        detail={t('settingsIntegration.animatedArtDetail')}
        icon={<Sparkles size={18} />}
        checked={motion}
        onChange={setMotion}
      />
    </>
  );
}

/**
 * The lyric sources a page can't ask itself (KuGou, Genius…), as in the
 * Lyrics dialog. Apple's hosts are granted under Apple Music, so they aren't
 * asked for twice.
 */
const LYRIC_ONLY_ORIGINS = LYRIC_EXTENSION_ORIGINS.filter((o) => !APPLE_ORIGINS.includes(o));
export function LyricSourcesAccess() {
  return <HostAccessValue {...useHostAccess(LYRIC_ONLY_ORIGINS)} />;
}

/** The Spotify row's words and button (SpotifyLibraryScreen's states). */
export function SpotifyIntegration() {
  const t = useT();
  const auth = useSpotifyAuth();
  const connect = useSetSpotifyConnected();
  const retry = useRefreshSpotifyAuth();
  if (auth.state !== 'ready') return <span className={settingsUi.value}>{spotifyText(auth)}</span>;
  const { browserSignedIn, connected, signedIn } = auth.auth;
  const action = !browserSignedIn
    ? { label: t('settingsIntegration.signIn'), run: openSpotifySignIn }
    : !connected
      ? { label: t('settingsIntegration.connect'), run: () => connect.mutate(true) }
      : !signedIn
        ? { label: t('common.retry'), run: () => retry.mutate() }
        : { label: t('settingsIntegration.disconnect'), run: () => connect.mutate(false) };
  return (
    <span className={settingsUi.value}>
      <span title={auth.auth.problem ?? undefined}>{spotifyText(auth)}</span>
      <button className={settingsUi.inlineButton} onClick={action.run} disabled={connect.isPending || retry.isPending}>
        {action.label}
      </button>
    </span>
  );
}

function spotifyText(auth: SpotifyAuthStatus): string {
  if (auth.state === 'checking') return i18nT('settingsAccount.checking');
  if (auth.state === 'unavailable') return i18nT('settingsIntegration.spotifyUnavailable');
  const { browserSignedIn, connected, signedIn, user } = auth.auth;
  if (!browserSignedIn) return i18nT('settingsIntegration.spotifyNotSignedIn');
  if (!connected) return i18nT('settingsAccount.disconnected');
  return signedIn
    ? i18nT('settingsIntegration.spotifySignedInAs', { name: user?.name ?? i18nT('settingsIntegration.yourAccount') })
    : i18nT('settingsIntegration.spotifyReadError');
}

export function DiscordIntegration() {
  const t = useT();
  const status = useDiscord();
  const connect = useDiscordConnect();
  const disconnect = useDiscordDisconnect();
  const text = discordText(status);
  if (status.state !== 'ready' || !status.discord.available) return <span className={settingsUi.value}>{text}</span>;
  const connected = status.discord.connected;
  return (
    <span className={settingsUi.value}>
      <span title={status.discord.problem ?? undefined}>{text}</span>
      <button
        className={settingsUi.inlineButton}
        onClick={() => (connected ? disconnect.mutate() : connect.mutate())}
        disabled={connect.isPending || disconnect.isPending}
      >
        {connected ? t('settingsIntegration.disconnect') : t('settingsIntegration.connect')}
      </button>
    </span>
  );
}

function discordText(status: DiscordStatus): string {
  if (status.state === 'checking') return i18nT('settingsAccount.checking');
  if (status.state === 'unavailable') return i18nT('settingsIntegration.discordUnavailable');
  const { available, connected, enabled, user, gateway, problem } = status.discord;
  if (!available) return i18nT('settingsIntegration.discordUnavailable');
  if (!connected || !user) return i18nT('settingsAccount.notConnected');
  if (!enabled) return i18nT('settingsIntegration.discordPresenceOff', { name: user.name });
  if (gateway === 'error') return problem ?? i18nT('settingsIntegration.discordCouldntConnect');
  if (gateway === 'ready') return i18nT('settingsIntegration.discordShowing', { name: user.name });
  if (gateway === 'connecting') return i18nT('settingsIntegration.discordConnecting', { name: user.name });
  return i18nT('settingsIntegration.discordOn', { name: user.name });
}

export function Toggle({
  label,
  detail,
  icon,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  detail?: string;
  icon?: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`${settingsUi.controlRow} ${disabled ? 'opacity-50' : ''}`}>
      {icon && (
        <span className={settingsUi.rowIcon} aria-hidden="true">
          {icon}
        </span>
      )}
      <span className={settingsUi.rowText}>
        <span>{label}</span>
        {detail && <span className={settingsUi.rowDetail}>{detail}</span>}
      </span>
      <LiquidSwitch checked={checked} disabled={disabled} onChange={onChange} />
    </label>
  );
}

/** Spotify Canvas behind the lyrics; only offered once signed in to Spotify. */
export function CanvasToggle() {
  const t = useT();
  const auth = useSpotifyAuth();
  const canvas = useSpotifySettings((s) => s.canvas);
  const setCanvas = useSpotifySettings((s) => s.setCanvas);
  if (auth.state !== 'ready' || !auth.auth.signedIn) return null;
  return (
    <Toggle
      label={t('settingsIntegration.canvasLabel')}
      detail={t('settingsIntegration.canvasDetail')}
      icon={<Clapperboard size={18} />}
      checked={canvas}
      onChange={setCanvas}
    />
  );
}

/** Discord presence (prompt §7.3): opt-in, with the one-line warning, then how the card reads. */
export function DiscordSettings() {
  const t = useT();
  const status = useDiscord();
  const setEnabled = useDiscordEnabled();
  const options = useDiscordOptions((s) => s.options);
  const set = useDiscordOptions((s) => s.set);
  if (status.state !== 'ready' || !status.discord.available || !status.discord.connected) return null;
  const on = status.discord.enabled;
  const activityTypes: { value: DiscordPresenceOptions['activityType']; label: string }[] = [
    { value: 'listening', label: t('settingsDiscord.activityListening') },
    { value: 'playing', label: t('settingsDiscord.activityPlaying') },
    { value: 'watching', label: t('settingsDiscord.activityWatching') },
    { value: 'competing', label: t('settingsDiscord.activityCompeting') },
  ];
  const statuses: { value: DiscordPresenceOptions['status']; label: string }[] = [
    { value: 'online', label: t('settingsDiscord.statusOnline') },
    { value: 'idle', label: t('settingsDiscord.statusIdle') },
    { value: 'dnd', label: t('settingsDiscord.statusDnd') },
    { value: 'invisible', label: t('settingsDiscord.statusInvisible') },
  ];
  return (
    <>
      <section className={settingsUi.group}>
        <Toggle label={t('settingsDiscord.showPlaying')} checked={on} onChange={(v) => setEnabled.mutate(v)} />
        {on && (
          <>
            <label className={settingsUi.controlRow}>
              <span>{t('settingsDiscord.activity')}</span>
              <Select
                label={t('settingsDiscord.activity')}
                value={options.activityType}
                options={activityTypes}
                onChange={(activityType) => set({ activityType })}
              />
            </label>
            <label className={settingsUi.controlRow}>
              <span>{t('settingsDiscord.name')}</span>
              <input
                className={settingsUi.input}
                placeholder={DISCORD_APP_NAME}
                value={options.activityName}
                onChange={(e) => set({ activityName: e.currentTarget.value })}
              />
            </label>
            <label className={settingsUi.controlRow}>
              <span>{t('settingsDiscord.status')}</span>
              <Select label={t('settingsDiscord.status')} value={options.status} options={statuses} onChange={(status) => set({ status })} />
            </label>
            <Toggle
              label={t('settingsDiscord.leadWithSong')}
              detail={t('settingsDiscord.leadWithSongDetail')}
              checked={options.useDetails}
              onChange={(v) => set({ useDetails: v })}
            />
            <Toggle label={t('settingsDiscord.listenButton')} checked={options.button1Visible} onChange={(v) => set({ button1Visible: v })} />
            {options.button1Visible && (
              <label className={settingsUi.controlRow}>
                <span>{t('settingsDiscord.listenButtonText')}</span>
                <input
                  className={settingsUi.input}
                  placeholder={DEFAULT_DISCORD_BUTTON_1}
                  value={options.button1Text}
                  onChange={(e) => set({ button1Text: e.currentTarget.value })}
                />
              </label>
            )}
            <Toggle label={t('settingsDiscord.griffinButton')} checked={options.button2Visible} onChange={(v) => set({ button2Visible: v })} />
            {options.button2Visible && (
              <label className={settingsUi.controlRow}>
                <span>{t('settingsDiscord.griffinButtonText')}</span>
                <input
                  className={settingsUi.input}
                  placeholder={DEFAULT_DISCORD_BUTTON_2}
                  value={options.button2Text}
                  onChange={(e) => set({ button2Text: e.currentTarget.value })}
                />
              </label>
            )}
          </>
        )}
      </section>
      <p className={settingsUi.footer}>{t('settingsDiscord.footerTokens')}</p>
    </>
  );
}
