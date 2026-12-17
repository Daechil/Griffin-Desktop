import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { createTranslator, type Locale, type TranslationParams } from '@bitchord/shared/i18n';
import { desktopEn, type DesktopI18nKey } from './en';
import { desktopKo } from './ko';

export { desktopEn, desktopKo, type DesktopI18nKey };

const translate = createTranslator<DesktopI18nKey>({
  en: desktopEn,
  ko: desktopKo,
});

export function desktopT(locale: Locale, key: DesktopI18nKey, params?: TranslationParams): string {
  return translate(locale, key, params);
}

export interface TrayPopupStrings {
  title: string;
  nowPlaying: string;
  nothingPlaying: string;
  openSong: string;
  play: string;
  pause: string;
  previous: string;
  next: string;
  shuffle: string;
  shuffleOn: string;
  shuffleOff: string;
  repeat: string;
  repeatStatusOff: string;
  repeatStatusAll: string;
  repeatStatusOne: string;
  mute: string;
  unmute: string;
  muted: string;
  like: string;
  unlike: string;
  addToPlaylist: string;
  startRadio: string;
  openApp: string;
  minimizeToTray: string;
  quitApp: string;
  back: string;
  loadingPlaylists: string;
  couldNotLoadPlaylists: string;
  noPlaylistsYet: string;
  adding: string;
  added: string;
  failed: string;
}

export function getTrayPopupStrings(locale: Locale): TrayPopupStrings {
  const appName = GRIFFIN_BRAND.appName;
  const t = (key: DesktopI18nKey, params?: TranslationParams) => desktopT(locale, key, params);
  return {
    title: t('tray.title', { appName }),
    nowPlaying: t('tray.nowPlaying'),
    nothingPlaying: t('tray.nothingPlaying'),
    openSong: t('tray.openSong'),
    play: t('tray.play'),
    pause: t('tray.pause'),
    previous: t('tray.previous'),
    next: t('tray.next'),
    shuffle: t('tray.shuffle'),
    shuffleOn: t('tray.shuffleOn'),
    shuffleOff: t('tray.shuffleOff'),
    repeat: t('tray.repeat'),
    repeatStatusOff: t('tray.repeatStatusOff'),
    repeatStatusAll: t('tray.repeatStatusAll'),
    repeatStatusOne: t('tray.repeatStatusOne'),
    mute: t('tray.mute'),
    unmute: t('tray.unmute'),
    muted: t('tray.muted'),
    like: t('tray.like'),
    unlike: t('tray.unlike'),
    addToPlaylist: t('tray.addToPlaylist'),
    startRadio: t('tray.startRadio'),
    openApp: t('tray.openApp', { appName }),
    minimizeToTray: t('tray.minimizeToTray'),
    quitApp: t('tray.quitApp', { appName }),
    back: t('tray.back'),
    loadingPlaylists: t('tray.loadingPlaylists'),
    couldNotLoadPlaylists: t('tray.couldNotLoadPlaylists'),
    noPlaylistsYet: t('tray.noPlaylistsYet'),
    adding: t('tray.adding'),
    added: t('tray.added'),
    failed: t('tray.failed'),
  };
}
