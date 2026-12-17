import {
  VerificationRequiredError,
  ZARZ_DEFAULT_USER_AGENT,
  ZarzError,
  sha256Hex,
  urlEncoded,
} from './zarzProtocol';
import type { ZarzFetch, ZarzSession } from './zarzSession';
import type { LosslessProviderId } from './losslessStore';

export interface LosslessTrack {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  coverUrl: string | null;
  /** `true` = explicit, `false` = clean, `null` = unknown/not provided by catalogue. */
  explicit: boolean | null;
}

export interface LosslessStreamFormat {
  codec: string | null;
  kbps: number | null;
  sampleRateHz: number | null;
  bitDepth: number | null;
}

export interface LosslessStream {
  url: string;
  format: LosslessStreamFormat;
  transport: 'dash' | null;
}

export interface LosslessProviderOptions {
  session: ZarzSession;
  userAgent?: () => string;
  fetchImpl?: ZarzFetch;
  now?: () => number;
  catalogueTimeoutMs?: number;
}

const CATALOGUE_TIMEOUT_MS = 15_000;

type JsonObj = Record<string, unknown>;

function asObj(v: unknown): JsonObj | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObj) : null;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(obj: JsonObj | null, key: string): string {
  if (!obj) return '';
  const v = obj[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function intOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null;
}

function floatOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function boolOrNull(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const lowered = v.trim().toLowerCase();
    if (lowered === 'true') return true;
    if (lowered === 'false') return false;
  }
  return null;
}

export const MAX_DASH_SEGMENTS = 10_000;

function parseIsoDurationSecAllowZero(attr: string | null | undefined): number | null {
  if (!attr) return null;
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/i.exec(attr.trim());
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return null;
  const sec = Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3_600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
  return Number.isFinite(sec) && sec >= 0 ? sec : null;
}

function parseIsoDurationSec(attr: string | null | undefined): number | null {
  const sec = parseIsoDurationSecAllowZero(attr);
  return sec !== null && sec > 0 ? sec : null;
}

function readXmlAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function validateSegmentTemplateBlock(
  openTag: string,
  innerXml: string,
  periodDurSec: number | null,
): boolean {
  const timescaleRaw = readXmlAttr(openTag, 'timescale');
  const timescale = timescaleRaw === null ? 1 : Number(timescaleRaw);
  if (!Number.isFinite(timescale) || timescale <= 0) return false;

  const ptoRaw = readXmlAttr(openTag, 'presentationTimeOffset');
  const presentationTimeOffset = ptoRaw === null ? 0 : Number(ptoRaw);
  if (!Number.isFinite(presentationTimeOffset) || presentationTimeOffset < 0) return false;

  const periodTicks = periodDurSec !== null ? Math.round(periodDurSec * timescale) : null;

  const timelineMatch = /<SegmentTimeline\b[^>]*>([\s\S]*?)<\/SegmentTimeline>/i.exec(innerXml);
  if (timelineMatch) {
    const sTags = timelineMatch[1]!.match(/<S\b[^>]*\/?>/gi) ?? [];
    if (sTags.length === 0) return false;

    const entries: Array<{ t: number | null; d: number; r: number }> = [];
    for (const tag of sTags) {
      const tRaw = readXmlAttr(tag, 't');
      const dRaw = readXmlAttr(tag, 'd');
      const rRaw = readXmlAttr(tag, 'r');
      const t = tRaw === null ? null : Number(tRaw);
      const d = Number(dRaw);
      const r = rRaw === null ? 0 : Number(rRaw);
      if (t !== null && (!Number.isFinite(t) || t < 0)) return false;
      if (!Number.isFinite(d) || d <= 0) return false;
      if (!Number.isFinite(r) || !Number.isInteger(r)) return false;
      entries.push({ t, d, r });
    }

    let time = 0;
    let totalSegments = 0;
    for (let i = 0; i < entries.length; i++) {
      const cur = entries[i]!;
      if (cur.t !== null) time = cur.t;

      let count: number;
      if (cur.r >= 0) {
        count = cur.r + 1;
      } else {
        const next = entries[i + 1];
        if (next) {
          if (next.t === null || next.t <= time) return false;
          count = Math.ceil((next.t - time) / cur.d);
        } else {
          if (periodTicks === null || periodTicks <= 0) return false;
          // GRIFFIN: DASH-IF timing model period end = presentationTimeOffset + periodDuration * timescale (A5).
          const endTick = presentationTimeOffset + periodTicks;
          if (endTick <= time) return false;
          count = Math.ceil((endTick - time) / cur.d);
        }
      }

      if (!Number.isSafeInteger(count) || count <= 0 || totalSegments + count > MAX_DASH_SEGMENTS) {
        return false;
      }
      totalSegments += count;
      time += count * cur.d;
    }
    return totalSegments > 0;
  }

  const durationRaw = readXmlAttr(openTag, 'duration');
  if (durationRaw !== null) {
    const duration = Number(durationRaw);
    if (!Number.isFinite(duration) || duration <= 0) return false;
    if (periodDurSec === null) return false;
    const count = Math.ceil((periodDurSec * timescale) / duration);
    if (!Number.isSafeInteger(count) || count <= 0 || count > MAX_DASH_SEGMENTS) return false;
  }
  return true;
}

function hasValidDashSegmentBounds(xml: string): boolean {
  const mpdTag = /<MPD\b[^>]*>/i.exec(xml)?.[0] ?? '';
  const mpdDurSec = parseIsoDurationSec(readXmlAttr(mpdTag, 'mediaPresentationDuration'));

  const periodMatches = [...xml.matchAll(/<Period\b([^>]*)>([\s\S]*?)<\/Period>/gi)];
  const periods =
    periodMatches.length > 0
      ? periodMatches.map((m) => ({
          openTag: `<Period${m[1] ?? ''}>`,
          body: m[2] ?? '',
        }))
      : [{ openTag: /<Period\b[^>]*>/i.exec(xml)?.[0] ?? '', body: xml }];

  for (let pIdx = 0; pIdx < periods.length; pIdx++) {
    const period = periods[pIdx]!;
    let periodDurSec = parseIsoDurationSec(readXmlAttr(period.openTag, 'duration'));
    if (periodDurSec === null) {
      const curStart = parseIsoDurationSecAllowZero(readXmlAttr(period.openTag, 'start'));
      if (periods.length <= 1) {
        if (mpdDurSec !== null) {
          const effective = curStart !== null ? mpdDurSec - curStart : mpdDurSec;
          periodDurSec = effective > 0 ? effective : null;
        }
      } else {
        const nextPeriod = periods[pIdx + 1];
        if (nextPeriod) {
          const nextStart = parseIsoDurationSecAllowZero(readXmlAttr(nextPeriod.openTag, 'start'));
          if (curStart !== null && nextStart !== null && nextStart > curStart) {
            periodDurSec = nextStart - curStart;
          }
        } else if (curStart !== null && mpdDurSec !== null && mpdDurSec > curStart) {
          periodDurSec = mpdDurSec - curStart;
        }
      }
    }
    // GRIFFIN: reject multi-period manifests when period end is unknown (A5).
    if (periods.length > 1 && periodDurSec === null) return false;

    // Validate ALL SegmentTemplate blocks across all AdaptationSets/Representations in this Period (A5).
    const pairedTemplates = [...period.body.matchAll(/<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/gi)];
    for (const m of pairedTemplates) {
      if (!validateSegmentTemplateBlock(`<SegmentTemplate${m[1] ?? ''}>`, m[2] ?? '', periodDurSec)) {
        return false;
      }
    }
    const selfClosingTemplates = [...period.body.matchAll(/<SegmentTemplate\b([^>]*)\/>/gi)];
    for (const m of selfClosingTemplates) {
      if (!validateSegmentTemplateBlock(`<SegmentTemplate${m[1] ?? ''}/>`, '', periodDurSec)) {
        return false;
      }
    }

    // Validate ALL SegmentList blocks across all AdaptationSets/Representations (A5).
    const segmentLists = [...period.body.matchAll(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/gi)];
    for (const m of segmentLists) {
      const segUrls = (m[1] ?? '').match(/<SegmentURL\b[^>]*\/?>/gi) ?? [];
      if (segUrls.length === 0 || segUrls.length > MAX_DASH_SEGMENTS) return false;
    }
  }

  return true;
}

/** Validates decoded DASH XML from Tidal: must be an `<MPD>` document with no `<ContentProtection>` and bounded timelines. */
export function isValidUnencryptedDashXml(xml: string): boolean {
  const trimmed = xml.trim();
  if (!/<MPD[\s>]/i.test(trimmed)) return false;
  if (/<ContentProtection\b/i.test(trimmed)) return false;
  return hasValidDashSegmentBounds(trimmed);
}

abstract class BaseLosslessProvider {
  abstract readonly id: LosslessProviderId;
  abstract readonly label: string;
  abstract readonly appVersion: string;

  readonly session: ZarzSession;
  protected readonly userAgent: () => string;
  protected readonly fetchImpl: ZarzFetch;
  protected readonly now: () => number;
  protected readonly catalogueTimeoutMs: number;

  constructor(options: LosslessProviderOptions) {
    this.session = options.session;
    this.userAgent = options.userAgent ?? (() => ZARZ_DEFAULT_USER_AGENT);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.catalogueTimeoutMs = options.catalogueTimeoutMs ?? CATALOGUE_TIMEOUT_MS;
  }

  abstract search(query: string, limit?: number): Promise<LosslessTrack[]>;
  abstract stream(trackId: string): Promise<LosslessStream | null>;

  /** One-use download ticket bound to `${provider}:track:${resource.toLowerCase()}`. */
  protected async ticket(provider: 'tid' | 'qbz', resource: string): Promise<string> {
    const payload = await this.session.post('/tickets', {
      capability: 'download_ticket',
      provider,
      resource_hash: sha256Hex(`${provider}:track:${resource.toLowerCase()}`),
    });
    const value = str(payload, 'ticket_id').trim() || str(payload, 'ticket').trim();
    if (!value) throw new ZarzError('Ticket response held no ticket');
    return value;
  }

  protected async httpJson(
    url: string,
    opts: {
      method?: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: string;
      contentType?: string;
    } = {},
  ): Promise<{ status: number; json: JsonObj | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.catalogueTimeoutMs);
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': this.userAgent(),
        ...(opts.headers ?? {}),
      };
      if (opts.contentType) {
        headers['Content-Type'] = opts.contentType;
      }
      const response = await this.fetchImpl(url, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body,
        redirect: 'manual',
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) return { status: response.status, json: null };
      try {
        return { status: response.status, json: asObj(JSON.parse(text)) };
      } catch {
        return { status: response.status, json: null };
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

export const TIDAL_APP_VERSION = 'tidal-web@1.2.5';
export const QOBUZ_APP_VERSION = 'qobuz-web@1.2.21';

/**
 * Built-in Tidal lossless provider (`tidal-web@1.2.5`).
 * Ported from Griffin-Desktop `LosslessProviders.kt` with inline Base64 DASH URI support for Shaka.
 */
export class TidalProvider extends BaseLosslessProvider {
  readonly id: LosslessProviderId = 'tidal';
  readonly label = 'Tidal';
  readonly appVersion = TIDAL_APP_VERSION;

  private static readonly API = 'https://tidal.com/v1';
  private static readonly TOKEN_URL = 'https://auth.tidal.com/v1/oauth2/token';
  private static readonly CLIENT_ID = 'txNoH4kkV41MfH25';
  private static readonly CLIENT_KEY = 'dQjy0MinCEvxi1O4UmxvxWnDjt4cgHBPw8ll6nYBk98=';

  private token = '';
  private tokenExpiresMs = 0;
  private tokenInFlight: Promise<string> | null = null;

  private async accessToken(): Promise<string> {
    if (this.token && this.now() < this.tokenExpiresMs) return this.token;
    if (this.tokenInFlight) return this.tokenInFlight;

    this.tokenInFlight = (async () => {
      try {
        if (this.token && this.now() < this.tokenExpiresMs) return this.token;
        const form = `client_id=${TidalProvider.CLIENT_ID}&client_secret=${urlEncoded(TidalProvider.CLIENT_KEY)}&grant_type=client_credentials`;
        const { status, json } = await this.httpJson(TidalProvider.TOKEN_URL, {
          method: 'POST',
          body: form,
          contentType: 'application/x-www-form-urlencoded',
        });
        if (!json) throw new ZarzError(`Tidal token request failed (HTTP ${status})`);
        const accessToken = str(json, 'access_token').trim();
        if (!accessToken) throw new ZarzError('Tidal gave no access token');
        const lifetimeSec = intOrNull(json.expires_in) ?? 3600;
        const ttlSec = Math.max(60, lifetimeSec - 60);
        this.token = accessToken;
        this.tokenExpiresMs = this.now() + ttlSec * 1000;
        return this.token;
      } finally {
        this.tokenInFlight = null;
      }
    })();

    return this.tokenInFlight;
  }

  async search(query: string, limit = 10): Promise<LosslessTrack[]> {
    const token = await this.accessToken();
    const url =
      `${TidalProvider.API}/search/tracks?query=${urlEncoded(query)}&limit=${limit}&offset=0` +
      '&countryCode=US&locale=en_US&deviceType=BROWSER';
    const { status, json } = await this.httpJson(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (status === 401) {
      this.token = '';
      this.tokenExpiresMs = 0;
    }
    const items = json && Array.isArray(json.items) ? json.items : null;
    if (!items) throw new ZarzError(`Tidal search failed (HTTP ${status})`);

    const tracks: LosslessTrack[] = [];
    for (const element of items) {
      const track = asObj(element);
      if (!track) continue;
      if (track.streamReady === false || str(track, 'streamReady') === 'false') continue;
      const id = str(track, 'id').trim();
      if (!id) continue;

      const baseTitle = str(track, 'title');
      const version = str(track, 'version').trim();
      const title = version ? `${baseTitle} (${version})` : baseTitle;

      const artists = asArray(track.artists)
        .map((a) => str(asObj(a), 'name').trim())
        .filter(Boolean)
        .join(', ');
      const artist = artists || str(asObj(track.artist), 'name').trim();

      const albumObj = asObj(track.album);
      const album = str(albumObj, 'title').trim() || null;
      const cover = str(albumObj, 'cover').trim();
      const coverUrl = cover ? `https://resources.tidal.com/images/${cover.replace(/-/g, '/')}/640x640.jpg` : null;

      tracks.push({
        id,
        title,
        artist,
        album,
        durationSec: intOrNull(track.duration),
        coverUrl,
        explicit: boolOrNull(track.explicit),
      });
    }
    return tracks;
  }

  async stream(trackId: string): Promise<LosslessStream | null> {
    const ticket = await this.ticket('tid', trackId);
    const payload = await this.session.post(
      '/dl/tid',
      { id: trackId, quality: 'LOSSLESS' },
      { 'X-Zarz-Ticket': ticket },
    );
    const data = asObj(payload.data);
    if (!data) return null;
    if (str(data, 'assetPresentation').toUpperCase() === 'PREVIEW') return null;

    const rawManifest = str(data, 'manifest').trim();
    if (!rawManifest) return null;

    let decoded: string;
    try {
      decoded = Buffer.from(rawManifest, 'base64').toString('utf8');
    } catch {
      return null;
    }
    if (!decoded.trim()) return null;

    const format: LosslessStreamFormat = {
      codec: 'flac',
      kbps: null,
      sampleRateHz: intOrNull(data.sampleRate),
      bitDepth: intOrNull(data.bitDepth),
    };

    if (decoded.trimStart().startsWith('{')) {
      const bts = (() => {
        try {
          return asObj(JSON.parse(decoded));
        } catch {
          return null;
        }
      })();
      if (!bts) return null;
      const firstUrl = asArray(bts.urls)
        .map((u) => (typeof u === 'string' ? u.trim() : ''))
        .find(Boolean);
      if (!firstUrl) return null;
      const mime = str(bts, 'mimeType').toLowerCase();
      const codec = mime.includes('flac') || !mime ? 'flac' : mime.split('/').pop() || 'flac';
      return {
        url: firstUrl,
        format: { ...format, codec },
        transport: null,
      };
    }

    if (!isValidUnencryptedDashXml(decoded)) return null;
    const normalizedBase64 = Buffer.from(decoded, 'utf8').toString('base64');
    return {
      url: `data:application/dash+xml;base64,${normalizedBase64}`,
      format,
      transport: 'dash',
    };
  }
}

/**
 * Built-in Qobuz Hi-Res lossless provider (`qobuz-web@1.2.21`).
 * Ported 1:1 from Griffin-Desktop `LosslessProviders.kt`.
 */
export class QobuzProvider extends BaseLosslessProvider {
  readonly id: LosslessProviderId = 'qobuz';
  readonly label = 'Qobuz';
  readonly appVersion = QOBUZ_APP_VERSION;

  private static readonly WIDGET_APP_ID = '735532640';
  private static readonly APP_ID = '798273057';

  async search(query: string, limit = 10): Promise<LosslessTrack[]> {
    const params = `query=${urlEncoded(query)}&limit=${limit}&offset=0`;
    let body: JsonObj | null = null;

    try {
      body = await this.session.get(`/qbz/track/search?${params}&app_id=${QobuzProvider.APP_ID}`);
    } catch (error) {
      // Never swallow VerificationRequiredError — propagate so session expiry is surfaced.
      if (error instanceof VerificationRequiredError) throw error;
      body = null;
    }

    if (!body) {
      const fallback = await this.httpJson(`https://www.qobuz.com/api.json/0.2/track/search?${params}`, {
        headers: { 'X-App-Id': QobuzProvider.WIDGET_APP_ID },
      });
      body = fallback.json;
    }

    const tracksObj = asObj(body?.tracks);
    const items = tracksObj && Array.isArray(tracksObj.items) ? tracksObj.items : null;
    if (!items) throw new ZarzError('Qobuz search returned no track list');

    const tracks: LosslessTrack[] = [];
    for (const element of items) {
      const track = asObj(element);
      if (!track) continue;
      if (track.streamable === false || str(track, 'streamable') === 'false') continue;
      const id = str(track, 'id').trim();
      if (!id) continue;

      const baseTitle = str(track, 'title');
      const version = str(track, 'version').trim();
      const title = version ? `${baseTitle} (${version})` : baseTitle;

      const albumObj = asObj(track.album);
      const performerName = str(asObj(track.performer), 'name').trim();
      const albumArtistName = str(asObj(albumObj?.artist), 'name').trim();
      const artist = performerName || albumArtistName;
      const album = str(albumObj, 'title').trim() || null;
      const coverUrl = str(asObj(albumObj?.image), 'large').trim() || null;

      tracks.push({
        id,
        title,
        artist,
        album,
        durationSec: intOrNull(track.duration),
        coverUrl,
        explicit: boolOrNull(track.parental_warning),
      });
    }
    return tracks;
  }

  async stream(trackId: string): Promise<LosslessStream | null> {
    const trackUrl = `https://open.qobuz.com/track/${trackId}`;
    // Qobuz tickets hash the full open.qobuz.com track URL, not the bare numeric id.
    const ticket = await this.ticket('qbz', trackUrl);
    const payload = await this.session.post(
      '/dl/qbz',
      {
        quality: 'hi-res-max',
        upload_to_r2: false,
        id: trackId,
        type: 'track',
        url: trackUrl,
      },
      { 'X-Zarz-Ticket': ticket },
    );

    const nested = asObj(payload.data);
    let url = '';
    for (const candidate of [payload, nested]) {
      if (!candidate) continue;
      for (const field of ['download_url', 'url', 'link']) {
        const value = str(candidate, field).trim();
        if (value) {
          url = value;
          break;
        }
      }
      if (url) break;
    }
    if (!url) return null;

    const rawRate = floatOrNull(payload.sampling_rate ?? nested?.sampling_rate);
    const sampleRateHz =
      rawRate !== null && rawRate > 0 ? Math.round(rawRate < 1000 ? rawRate * 1000 : rawRate) : null;
    const bitDepth = intOrNull(payload.bit_depth ?? nested?.bit_depth);

    return {
      url,
      format: {
        codec: 'flac',
        kbps: null,
        bitDepth,
        sampleRateHz,
      },
      transport: null,
    };
  }
}

export type LosslessProvider = TidalProvider | QobuzProvider;
