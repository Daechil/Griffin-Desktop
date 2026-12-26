import type { Innertube, Types, YTMusic } from 'youtubei.js/web';
import { getBridge } from '@/extension/bridge';
import { ensureYtAuth, identityOf, noteMusicIdentity } from '@/extension/useYtAuth';
import { trackLog } from '../trackLog';

/**
 * The page's YouTube.js instance, created on first use (YouTube.js is large,
 * prompt §3). All of its requests leave from the browser itself; the
 * extension's declarativeNetRequest rules supply the YouTube headers
 * (extension/lib/rules.ts).
 */
let instance: Promise<Innertube> | null = null;

export function getInnertube(): Promise<Innertube> {
  instance ??= create().catch((error: unknown) => {
    instance = null;
    throw error;
  });
  return instance;
}

// GRIFFIN: YouTube refuses some anonymous sessions their streams past the first ~1 MB (HTTP 403, every
// song, every time), and YouTube.js keeps the session on disk, so it would be used again after a restart.
/** What YouTube.js stores its session under (Session.fromCache). */
const SESSION_CACHE_KEY = 'innertube_session_data';
/** New sessions asked for in [RENEW_WINDOW_MS] at most, whoever asks: past that the refusal isn't the session's. */
const MAX_RENEWALS = 4;
const RENEW_WINDOW_MS = 10 * 60_000;
let renewedAt: number[] = [];

/**
 * GRIFFIN: a new anonymous session in place of [refused], whose streams googlevideo answers with 403.
 * One already made meanwhile (the other deck, AutoMix's analysis) is shared rather than made again.
 * Null when there is none to be had: the caller then moves to another client.
 */
export async function renewAnonymousSession(refused: Innertube): Promise<Innertube | null> {
  const before = instance;
  const held = await before?.catch(() => null);
  if (instance !== before) return (await instance?.catch(() => null)) ?? null;
  if (held && held !== refused) return held;
  const now = Date.now();
  renewedAt = renewedAt.filter((at) => now - at < RENEW_WINDOW_MS);
  if (renewedAt.length >= MAX_RENEWALS) return null;
  renewedAt.push(now);
  trackLog.w('YouTube refused this anonymous session its stream; starting a new one');
  instance = null;
  const renewed = (async () => {
    await refused.session.cache?.remove(SESSION_CACHE_KEY).catch(() => {});
    return create();
  })().catch((error: unknown) => {
    if (instance === renewed) instance = null;
    throw error;
  });
  instance = renewed;
  return renewed.catch(() => null);
}

/**
 * A second instance for signed-in requests (prompt §5.3). Its InnerTube calls
 * go through the extension (`yt.fetch` with `auth`), which adds the user's
 * session; everything else (the session bootstrap, the player script) loads
 * like the anonymous instance's. The page never holds a cookie, so YouTube.js
 * is told it is signed in rather than given one.
 */
let signedInstance: Promise<Innertube> | null = null;

export function getSignedInnertube(): Promise<Innertube> {
  signedInstance ??= create(signedFetch).then(
    (yt) => {
      // Lifts YouTube.js's "must be signed in" checks (library pages). With
      // no cookie and no OAuth token it adds no credentials of its own.
      yt.session.logged_in = true;
      return yt;
    },
    (error: unknown) => {
      signedInstance = null;
      throw error;
    },
  );
  return signedInstance;
}

/** The instance browse requests should use: signed in when the user is, anonymous otherwise. */
export async function getMusicClient(): Promise<Innertube> {
  const auth = await ensureYtAuth().catch(() => null);
  // A failed auth read browses anonymously, and says so, so the answer that
  // does come later reloads what was read meanwhile (useYtAuth.adopt).
  noteMusicIdentity(auth ? identityOf(auth) : 'anonymous');
  return auth?.signedIn ? getSignedInnertube() : getInnertube();
}

/** YouTube Music song-filter search params (`SearchFilter` protobuf for `musicSearchType.song = true`). */
const YTMUSIC_SONG_FILTER_PARAMS = 'EgWKAQIIAQ%3D%3D';

function abortErrorFromSignal(signal: AbortSignal): DOMException {
  const reason = signal.reason;
  if (reason instanceof DOMException && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return reason;
  }
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return new DOMException(reason.message || 'Aborted', reason.name);
  }
  return new DOMException('Aborted', 'AbortError');
}

/**
 * Runs a YouTube Music song search while propagating `AbortSignal` directly into
 * `simpleRequestFetch` (`fetch`) or `signedFetch` (`bridge.call('yt.fetch', ..., { signal })`) (B6).
 */
export async function searchMusicSongsWithSignal(
  yt: Innertube,
  query: string,
  signal: AbortSignal,
): Promise<YTMusic.Search> {
  if (signal.aborted) throw abortErrorFromSignal(signal);
  const { Constants, YTMusic: YtMusicNs } = await import('youtubei.js/web');
  if (signal.aborted) throw abortErrorFromSignal(signal);
  const session = yt.session;
  const context = {
    ...session.context,
    client: {
      ...session.context.client,
      clientName: Constants.CLIENTS.YTMUSIC.NAME,
      clientVersion: Constants.CLIENTS.YTMUSIC.VERSION,
    },
  };
  const fetcher = session.logged_in ? signedFetch : simpleRequestFetch;
  const response = await fetcher(
    `https://music.youtube.com/youtubei/v1/search?alt=json&prettyPrint=false&key=${encodeURIComponent(session.api_key)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context,
        query,
        params: YTMUSIC_SONG_FILTER_PARAMS,
        isAudioOnly: true,
      }),
      signal,
    },
  );
  if (signal.aborted) throw abortErrorFromSignal(signal);
  if (!response.ok) throw new Error(`YouTube Music search failed: ${response.status}`);
  const data = await response.json();
  if (signal.aborted) throw abortErrorFromSignal(signal);
  return new YtMusicNs.Search(
    { success: true, status_code: response.status, data } as never,
    yt.actions,
    true,
  );
}

/** The Android Music version YouTube currently serves timed lyrics to. */
const ANDROID_MUSIC_VERSION = '7.21.50';

/**
 * YouTube Music only serves its timed lyrics to the phone app: the web client
 * is answered with the plain description shelf. youtubei.js's own
 * `YTMUSIC_ANDROID` client is pinned to 5.34.51, which YouTube now rejects, so
 * this asks with a current Android Music context instead.
 *
 * Everything but the client context is the library's own simple request (see
 * [simpleRequestFetch]); the body carries the client name and version because
 * the extension strips the headers that would otherwise say the same thing.
 */
export async function browseAsAndroidMusic(yt: Innertube, browseId: string): Promise<unknown> {
  const session = yt.session;
  const context = {
    ...session.context,
    client: {
      ...session.context.client,
      clientName: 'ANDROID_MUSIC',
      clientVersion: ANDROID_MUSIC_VERSION,
      clientFormFactor: 'SMALL_FORM_FACTOR',
      androidSdkVersion: 33,
      osName: 'Android',
      osVersion: '13',
      platform: 'MOBILE',
      userAgent: `com.google.android.apps.youtube.music/${ANDROID_MUSIC_VERSION} (Linux; U; Android 13) gzip`,
    },
  };
  delete context.client.configInfo;
  delete context.client.browserName;
  delete context.client.browserVersion;

  const response = await simpleRequestFetch(
    `https://music.youtube.com/youtubei/v1/browse?alt=json&prettyPrint=false&key=${encodeURIComponent(session.api_key)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context, browseId }),
    },
  );
  if (!response.ok) throw new Error(`YouTube Music browse failed: ${response.status}`);
  return response.json();
}

const YOUTUBE_HOSTS = new Set(['music.youtube.com', 'www.youtube.com', 'youtube.com']);

/** Headers a page may send without triggering a CORS preflight. */
const SAFELISTED = new Set(['accept', 'accept-language', 'content-language']);

/**
 * youtubei answers CORS preflights with 400 (measured; fixtures/README.md),
 * so InnerTube calls must be "simple" requests: a text/plain body and no
 * custom headers. youtubei parses the JSON body regardless of the declared
 * type, and everything the dropped headers carried (client name and version,
 * visitor data) is also in the body's `context.client`. Origin, Referer and
 * X-Origin are added by the extension's rule.
 */
async function simpleRequestFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : input.toString());

  if (!YOUTUBE_HOSTS.has(url.hostname) || url.pathname.startsWith('/api/jnn/')) {
    return fetch(input, init);
  }

  const method = init?.method ?? request?.method ?? 'GET';
  const source = new Headers(init?.headers ?? request?.headers);
  const headers = new Headers();
  source.forEach((value, key) => {
    if (SAFELISTED.has(key.toLowerCase())) headers.set(key, value);
  });

  let body: BodyInit | null | undefined = init?.body;
  if (body === undefined && request && method !== 'GET' && method !== 'HEAD') {
    body = await request.text();
  }
  if (body != null) headers.set('Content-Type', 'text/plain;charset=UTF-8');

  return fetch(url, {
    method,
    headers,
    body: body ?? null,
    signal: init?.signal ?? request?.signal ?? null,
    // Anonymous: the user's YouTube cookies never ride along on page requests.
    credentials: 'omit',
  });
}

function isInnertubeCall(url: URL): boolean {
  return (url.hostname === 'music.youtube.com' || url.hostname === 'www.youtube.com') && url.pathname.startsWith('/youtubei/');
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/** InnerTube calls through the extension, signed as the chosen channel; the rest as simpleRequestFetch. */
async function signedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : input.toString());
  if (!isInnertubeCall(url)) return simpleRequestFetch(input, init);

  const bridge = getBridge();
  if (!bridge) throw new Error('Signed-in requests need the BitChord extension');
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase() as 'GET' | 'POST';
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? request?.headers).forEach((value, key) => (headers[key] = value));
  let body = init?.body ?? undefined;
  if (body === undefined && request && method !== 'GET') body = await request.text();
  if (body != null && typeof body !== 'string') body = await new Response(body).text();

  const response = await bridge.call(
    'yt.fetch',
    { url: url.toString(), method, headers, ...(typeof body === 'string' && { body }), auth: true },
    { ...(init?.signal && { signal: init.signal }) },
  );
  const payload = response.bodyEncoding === 'base64' ? decodeBase64(response.body) : response.body;
  return new Response(response.status === 204 || response.status === 304 ? null : payload, {
    status: response.status,
    headers: response.headers,
  });
}

async function isFirstRun(): Promise<boolean> {
  try {
    const databases = await indexedDB.databases();
    return !databases.some((db) => db.name === 'youtubei.js');
  } catch {
    return true;
  }
}

async function create(fetch: typeof globalThis.fetch = simpleRequestFetch): Promise<Innertube> {
  const started = performance.now();
  const { Innertube, Platform, UniversalCache } = await import('youtubei.js/web');

  // Runs the player's signature and n-parameter functions, which YouTube.js
  // extracts from YouTube's player script (as Kira does).
  Platform.shim.eval = async (data: Types.BuildScriptResult, env: Record<string, Types.VMPrimative>) => {
    const properties: string[] = [];
    if (env.n) properties.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
    if (env.sig) properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
    return new Function(`${data.output}\nreturn { ${properties.join(', ')} }`)();
  };

  const firstRun = await isFirstRun();
  try {
    const yt = await Innertube.create({
      cache: new UniversalCache(true),
      fetch,
      retrieve_player: true,
    });
    const client = yt.session.context.client;
    trackLog.i(
      `InnerTube ready in ${Math.round(performance.now() - started)}ms ` +
        `(${client.clientName} ${client.clientVersion}, player ${yt.session.player?.player_id ?? 'none'})`,
    );
    return yt;
  } catch (error) {
    // YouTube.js falls back to a locally generated session when /sw.js_data
    // fails on the very first run, and those sessions fail playback later.
    // Dropping its cache makes the next start retry for real (Kira does this).
    if (firstRun) indexedDB.deleteDatabase('youtubei.js');
    trackLog.e(`InnerTube failed to start: ${String(error)}`);
    throw error;
  }
}
