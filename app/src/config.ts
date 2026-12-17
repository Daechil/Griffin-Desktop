import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';

/** Build-time configuration, from Vite's `VITE_*` environment variables. */
export const config = {
  /** Pinned in development by the manifest `key` (extension/wxt.config.ts). */
  chromiumExtensionId: import.meta.env.VITE_EXTENSION_ID_CHROMIUM || DEV_EXTENSION_ID,
  /** The extension packages (extension: `pnpm package` copies them into public/downloads). */
  extensionChromeUrl: import.meta.env.VITE_EXTENSION_CHROME_URL || '/downloads/bitchord-extension-chrome.zip',
  extensionFirefoxUrl: import.meta.env.VITE_EXTENSION_FIREFOX_URL || '/downloads/bitchord-extension-firefox.zip',
  /** The version the zips above hold, for the "update available" notice. */
  extensionManifestUrl: import.meta.env.VITE_EXTENSION_MANIFEST_URL || '/downloads/extension.json',
  // GRIFFIN: point Android link and default Listen Together server to Griffin.
  androidAppUrl: import.meta.env.VITE_ANDROID_APP_URL || GRIFFIN_BRAND.androidReleasesUrl,
  /** Listen Together server (defaults to https://griffin-music.party). */
  partyServerUrl: import.meta.env.VITE_PARTY_SERVER_URL || GRIFFIN_BRAND.defaultPartyServer,
  /** Live presence ping (`/api/presence`) is disabled by default in Griffin. */
  livePresenceEnabled:
    import.meta.env.VITE_LIVE_PRESENCE_ENABLED === 'true' ? true : GRIFFIN_BRAND.livePresenceEnabled,
  /**
   * Running in the desktop app (desktop), whose preload sets this flag.
   * The app is its own bridge there, so nothing asks for the extension.
   */
  desktop: typeof window !== 'undefined' && !!(window as { bitchordDesktop?: unknown }).bitchordDesktop,
} as const;
