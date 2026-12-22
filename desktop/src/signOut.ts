import { session } from 'electron';
import type { BridgeRequest, BridgeResponse } from '@bitchord/shared/bridge';

/**
 * Signing out in the desktop app (adapted from BitChord-PC a555124f + P2-5, P3-9).
 * Disconnecting forgets only that service's cookies and site storage so the
 * next sign-in asks for an account afresh without touching Tidal/Qobuz/Muzo
 * sessions, AI keys, or any other app data.
 */

export type SignOutService = 'youtube' | 'spotify' | 'discord';

export interface CookieEntryLike {
  domain?: string;
  name: string;
  path?: string;
  secure?: boolean;
}

export interface SessionLike {
  cookies: {
    get(filter: Record<string, unknown>): Promise<CookieEntryLike[]>;
    remove(url: string, name: string): Promise<void>;
    flushStore(): Promise<void>;
  };
  clearStorageData(options: { origin?: string; storages?: string[] }): Promise<void>;
}

const SITES: Record<SignOutService, { cookieDomain: RegExp; origins: string[] }> = {
  youtube: {
    // Google signs in on google.com and, for some countries, its local domain too (google.co.kr…).
    cookieDomain: /(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|youtube\.com)$/i,
    origins: [
      'https://accounts.google.com',
      'https://myaccount.google.com',
      'https://www.google.com',
      'https://music.youtube.com',
      'https://www.youtube.com',
    ],
  },
  spotify: {
    cookieDomain: /(^|\.)spotify\.com$/i,
    origins: ['https://accounts.spotify.com', 'https://open.spotify.com', 'https://www.spotify.com'],
  },
  discord: {
    // The token the presence uses is read from discord.com's localStorage.
    cookieDomain: /(^|\.)discord\.com$/i,
    origins: ['https://discord.com', 'https://www.discord.com'],
  },
};

const SITE_STORAGES = ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem'] as const;

function matchesServiceCookie(service: SignOutService, cookie: CookieEntryLike): boolean {
  return Boolean(cookie.domain && SITES[service].cookieDomain.test(cookie.domain.replace(/^\./, '')));
}

/** Which service a bridge call signs out of, or null when it isn't a sign-out. */
export function signOutOf(request: BridgeRequest): SignOutService | null {
  const params = request.params as { connected?: unknown } | undefined;
  if (request.method === 'yt.setConnected' && params?.connected === false) return 'youtube';
  if (request.method === 'spotify.setConnected' && params?.connected === false) return 'spotify';
  if (request.method === 'discord.disconnect') return 'discord';
  return null;
}

/**
 * Removes only [service]'s cookies and site storage from [targetSession], then
 * re-checks that service's cookies. Returns `true` only when the re-check succeeds
 * and zero matching cookies remain (P2-5).
 */
export async function forgetSession(
  service: SignOutService,
  targetSession: SessionLike = session.defaultSession as unknown as SessionLike,
): Promise<boolean> {
  const { origins } = SITES[service];
  const jar = targetSession.cookies;
  const cookies = await jar.get({}).catch(() => []);
  await Promise.all(
    cookies
      .filter((cookie) => matchesServiceCookie(service, cookie))
      .map((cookie) => {
        const host = cookie.domain!.replace(/^\./, '');
        const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path ?? '/'}`;
        return jar.remove(url, cookie.name).catch(() => undefined);
      }),
  );
  await Promise.all(
    origins.map((origin) =>
      targetSession
        .clearStorageData({
          origin,
          storages: [...SITE_STORAGES],
        })
        .catch(() => undefined),
    ),
  );
  await jar.flushStore().catch(() => undefined);

  // P2-5: verify no cookies for this service survived clearing.
  try {
    const remaining = await jar.get({});
    return !remaining.some((cookie) => matchesServiceCookie(service, cookie));
  } catch {
    return false;
  }
}

/**
 * Wraps the extension bridge dispatcher with desktop sign-out cookie clearing.
 * For YouTube and Spotify, resets `connected: true` only after confirming the
 * service's cookies are gone; if any cookie remains or verification fails,
 * forwards the original `connected: false` request so the account stays disconnected.
 */
export function createSignOutBridgeHandler<TCtx>(
  dispatch: (message: BridgeRequest, ctx: TCtx) => Promise<BridgeResponse>,
  forget: (service: SignOutService) => Promise<boolean> = forgetSession,
): (message: BridgeRequest, ctx: TCtx) => Promise<BridgeResponse> {
  return async (message, ctx) => {
    const service = signOutOf(message);
    if (!service) return dispatch(message, ctx);
    if (service === 'discord') {
      const response = await dispatch(message, ctx);
      await forget('discord');
      return response;
    }
    const cleared = await forget(service);
    if (!cleared) {
      return dispatch(message, ctx);
    }
    // Confirmed signed out: restore `connected: true` so the next sign-in works without an extra Connect step.
    return dispatch({ ...message, params: { connected: true } } as BridgeRequest, ctx);
  };
}
