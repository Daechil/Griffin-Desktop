import {
  VerificationRequiredError,
  ZARZ_DEFAULT_USER_AGENT,
  ZarzError,
  sha256Hex,
  urlEncoded,
} from './zarzProtocol';
import type { ZarzCallOptions, ZarzFetch, ZarzSession } from './zarzSession';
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
  /** Advertised maximum bit depth from catalogue search metadata, when known. */
  maxBitDepth?: number | null;
  /** Advertised maximum sample rate in Hz from catalogue search metadata, when known. */
  maxSampleRateHz?: number | null;
  /** The recording's ISRC as the catalogue states it, when it does. */
  isrc?: string | null;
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

interface ExactRational {
  num: bigint;
  den: bigint;
}

function parseNonNegDecimalRational(raw: string | null | undefined): ExactRational | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const m = /^(\d+)(?:\.(\d+))?$|^\.(\d+)$/.exec(trimmed);
  if (!m) return null;
  const intPart = m[1] ?? '0';
  const fracRaw = m[2] ?? m[3] ?? '';
  const fracPart = fracRaw.replace(/0+$/, '');
  const den = 10n ** BigInt(fracPart.length);
  const num = BigInt(intPart) * den + (fracPart ? BigInt(fracPart) : 0n);
  return { num, den };
}

function parseIsoDurationRationalAllowZero(attr: string | null | undefined): ExactRational | null {
  if (!attr) return null;
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?|\.\d+)S)?$/i.exec(attr.trim());
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return null;
  const wholeSec = BigInt(m[1] ?? 0) * 86_400n + BigInt(m[2] ?? 0) * 3_600n + BigInt(m[3] ?? 0) * 60n;
  if (!m[4]) return { num: wholeSec, den: 1n };
  const secRat = parseNonNegDecimalRational(m[4]);
  if (!secRat) return null;
  return { num: wholeSec * secRat.den + secRat.num, den: secRat.den };
}

function parseIsoDurationRational(attr: string | null | undefined): ExactRational | null {
  const rat = parseIsoDurationRationalAllowZero(attr);
  return rat !== null && rat.num > 0n ? rat : null;
}

function subtractPositiveRational(a: ExactRational, b: ExactRational): ExactRational | null {
  const num = a.num * b.den - b.num * a.den;
  if (num <= 0n) return null;
  return { num, den: a.den * b.den };
}

function addRational(a: ExactRational, b: ExactRational): ExactRational {
  return { num: a.num * b.den + b.num * a.den, den: a.den * b.den };
}

function multiplyRational(a: ExactRational, b: ExactRational): ExactRational {
  return { num: a.num * b.num, den: a.den * b.den };
}

function numberToNonNegRational(value: number): ExactRational | null {
  if (!Number.isFinite(value) || value < 0) return null;
  if (Number.isInteger(value)) return { num: BigInt(value), den: 1n };
  const s = value.toString();
  const expIdx = s.search(/[eE]/);
  if (expIdx < 0) return parseNonNegDecimalRational(s);
  const mantissa = parseNonNegDecimalRational(s.slice(0, expIdx));
  if (!mantissa) return null;
  const exp = Number.parseInt(s.slice(expIdx + 1), 10);
  if (!Number.isSafeInteger(exp)) return null;
  if (exp >= 0) return { num: mantissa.num * 10n ** BigInt(exp), den: mantissa.den };
  return { num: mantissa.num, den: mantissa.den * 10n ** BigInt(-exp) };
}

function ceilPositiveRationalDivBig(a: ExactRational, b: ExactRational): bigint | null {
  if (a.num <= 0n || b.num <= 0n) return null;
  const qNum = a.num * b.den;
  const qDen = a.den * b.num;
  return (qNum + qDen - 1n) / qDen;
}

/**
 * Genuine XML opening-tag attribute tokenizer (P2-3).
 * Parses `name="value"` / `name='value'` pairs strictly outside quote boundaries
 * so text inside another attribute's value (e.g. `media="seg.m4s?timescale='1'"`)
 * can never be misread as an element attribute.
 */
function parseXmlOpenTagAttrs(openTag: string): Map<string, string> | null {
  if (openTag.length < 3 || openTag[0] !== '<' || openTag[openTag.length - 1] !== '>') return null;
  const end = openTag.length - 1;
  let pos = 1;
  if (pos >= end || !/[A-Za-z_]/.test(openTag[pos]!)) return null;
  pos++;
  while (pos < end && /[\w:.-]/.test(openTag[pos]!)) pos++;

  const attrs = new Map<string, string>();
  const isWs = (ch: string) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';

  while (pos < end) {
    const wsStart = pos;
    while (pos < end && isWs(openTag[pos]!)) pos++;
    if (pos >= end) break;
    if (openTag[pos] === '/') {
      pos++;
      while (pos < end && isWs(openTag[pos]!)) pos++;
      return pos === end ? attrs : null;
    }
    if (pos === wsStart) return null;

    const nameStart = pos;
    if (!/[A-Za-z_]/.test(openTag[pos]!)) return null;
    pos++;
    while (pos < end && /[\w:.-]/.test(openTag[pos]!)) pos++;
    const attrName = openTag.slice(nameStart, pos).toLowerCase();

    while (pos < end && isWs(openTag[pos]!)) pos++;
    if (pos >= end || openTag[pos] !== '=') return null;
    pos++;
    while (pos < end && isWs(openTag[pos]!)) pos++;
    if (pos >= end) return null;

    const quote = openTag[pos]!;
    if (quote !== '"' && quote !== "'") return null;
    pos++;
    const valStart = pos;
    const closeQuote = openTag.indexOf(quote, valStart);
    if (closeQuote === -1 || closeQuote >= end) return null;
    if (attrs.has(attrName)) return null;
    attrs.set(attrName, openTag.slice(valStart, closeQuote));
    pos = closeQuote + 1;
  }

  return attrs;
}

function readXmlAttr(attrs: Map<string, string>, name: string): string | null {
  return attrs.get(name.toLowerCase()) ?? null;
}

interface XmlElementNode {
  name: string;
  attrs: Map<string, string>;
  innerXml: string;
  selfClosing: boolean;
}

/**
 * Lightweight, comment/quote-aware XML element scanner for DASH manifests (P2-3).
 * Pairs each element strictly with its own tokenized attributes and inner XML so a
 * self-closing `<SegmentTemplate ... />` can never span across to a subsequent
 * `</SegmentTemplate>`, and quoted attribute text can never match as another attribute.
 */
function scanXmlElements(xml: string): XmlElementNode[] | null {
  const elements: XmlElementNode[] = [];
  const stack: Array<{ name: string; lower: string; attrs: Map<string, string>; contentStart: number }> = [];
  let i = 0;
  const len = xml.length;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end === -1) return null;
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) return null;
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }

    // Find closing `>` while skipping quoted attribute values.
    let j = lt + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = xml[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len || quote !== null) return null;

    const rawTag = xml.slice(lt, j + 1);
    const inner = xml.slice(lt + 1, j).trim();
    i = j + 1;
    if (!inner) return null;

    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim();
      const lower = closeName.toLowerCase();
      const top = stack.pop();
      if (!top || top.lower !== lower) return null;
      elements.push({
        name: top.name,
        attrs: top.attrs,
        innerXml: xml.slice(top.contentStart, lt),
        selfClosing: false,
      });
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(inner);
    if (!nameMatch) return null;
    const tagName = nameMatch[1]!;
    const attrs = parseXmlOpenTagAttrs(rawTag);
    if (!attrs) return null;
    if (selfClosing) {
      elements.push({
        name: tagName,
        attrs,
        innerXml: '',
        selfClosing: true,
      });
    } else {
      stack.push({
        name: tagName,
        lower: tagName.toLowerCase(),
        attrs,
        contentStart: i,
      });
    }
  }

  if (stack.length !== 0) return null;
  return elements;
}

function xmlLocalName(name: string): string {
  const colon = name.lastIndexOf(':');
  return (colon >= 0 ? name.slice(colon + 1) : name).toLowerCase();
}

function validateSegmentTemplateBlock(
  attrs: Map<string, string>,
  innerXml: string,
  periodDur: ExactRational | null,
): boolean {
  const timescaleRaw = readXmlAttr(attrs, 'timescale');
  const timescale = timescaleRaw === null ? 1 : Number(timescaleRaw);
  const timescaleRat = timescaleRaw === null ? { num: 1n, den: 1n } : numberToNonNegRational(timescale);
  if (!Number.isFinite(timescale) || timescale <= 0 || !timescaleRat || timescaleRat.num <= 0n) return false;

  const ptoRaw = readXmlAttr(attrs, 'presentationTimeOffset');
  const presentationTimeOffset = ptoRaw === null ? 0 : Number(ptoRaw);
  const ptoRat = ptoRaw === null ? { num: 0n, den: 1n } : numberToNonNegRational(presentationTimeOffset);
  if (!Number.isFinite(presentationTimeOffset) || presentationTimeOffset < 0 || !ptoRat) return false;

  // GRIFFIN (A5 / P2-2): exact rational arithmetic avoids both fractional truncation and float boundary overshoot.
  const periodTicks = periodDur !== null ? multiplyRational(periodDur, timescaleRat) : null;

  const childElements = innerXml.trim() ? scanXmlElements(innerXml) : [];
  if (childElements === null) return false;
  const timelines = childElements.filter((el) => xmlLocalName(el.name) === 'segmenttimeline');
  if (timelines.length > 0) {
    for (const timeline of timelines) {
      const timelineChildren = timeline.innerXml.trim() ? scanXmlElements(timeline.innerXml) : [];
      if (timelineChildren === null) return false;
      const sElements = timelineChildren.filter((el) => xmlLocalName(el.name) === 's');
      if (sElements.length === 0) return false;

      const entries: Array<{ t: number | null; d: number; r: number }> = [];
      for (const sEl of sElements) {
        const tRaw = readXmlAttr(sEl.attrs, 't');
        const dRaw = readXmlAttr(sEl.attrs, 'd');
        const rRaw = readXmlAttr(sEl.attrs, 'r');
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
      for (let idx = 0; idx < entries.length; idx++) {
        const cur = entries[idx]!;
        if (cur.t !== null) time = cur.t;

        let count: number;
        if (cur.r >= 0) {
          count = cur.r + 1;
        } else {
          const timeRat = numberToNonNegRational(time);
          const dRat = numberToNonNegRational(cur.d);
          if (!timeRat || !dRat || dRat.num <= 0n) return false;
          const next = entries[idx + 1];
          if (next) {
            if (next.t === null || next.t <= time) return false;
            const nextRat = numberToNonNegRational(next.t);
            const span = nextRat ? subtractPositiveRational(nextRat, timeRat) : null;
            const countBig = span ? ceilPositiveRationalDivBig(span, dRat) : null;
            if (countBig === null || countBig <= 0n || countBig > BigInt(MAX_DASH_SEGMENTS)) return false;
            count = Number(countBig);
          } else {
            if (periodTicks === null || periodTicks.num <= 0n) return false;
            // GRIFFIN: DASH-IF timing model period end = presentationTimeOffset + periodDuration * timescale (A5 / P2-2).
            const endTick = addRational(ptoRat, periodTicks);
            const remaining = subtractPositiveRational(endTick, timeRat);
            if (!remaining) return false;
            const countBig = ceilPositiveRationalDivBig(remaining, dRat);
            if (countBig === null || countBig <= 0n || countBig > BigInt(MAX_DASH_SEGMENTS)) return false;
            count = Number(countBig);
          }
        }

        if (!Number.isSafeInteger(count) || count <= 0 || totalSegments + count > MAX_DASH_SEGMENTS) {
          return false;
        }
        totalSegments += count;
        time += count * cur.d;
      }
      if (totalSegments <= 0) return false;
    }
    return true;
  }

  const durationRaw = readXmlAttr(attrs, 'duration');
  if (durationRaw !== null) {
    const duration = Number(durationRaw);
    const durationRat = numberToNonNegRational(duration);
    if (!Number.isFinite(duration) || duration <= 0 || !durationRat || durationRat.num <= 0n) return false;
    if (periodTicks === null) return false;
    const countBig = ceilPositiveRationalDivBig(periodTicks, durationRat);
    if (countBig === null || countBig <= 0n || countBig > BigInt(MAX_DASH_SEGMENTS)) return false;
  }
  return true;
}

function hasValidDashSegmentBounds(xml: string): boolean {
  const elements = scanXmlElements(xml);
  if (!elements) return false;

  const mpds = elements.filter((el) => xmlLocalName(el.name) === 'mpd');
  if (mpds.length !== 1) return false;
  if (elements.some((el) => xmlLocalName(el.name) === 'contentprotection')) return false;

  const mpdDur = parseIsoDurationRational(readXmlAttr(mpds[0]!.attrs, 'mediaPresentationDuration'));

  // GRIFFIN (A5): reject multi-Period DASH manifests (2+ <Period> elements) until full concatenation exists.
  const periods = elements.filter((el) => xmlLocalName(el.name) === 'period');
  if (periods.length > 1) return false;

  const activePeriod = periods[0] ?? {
    name: 'Period',
    attrs: new Map<string, string>(),
    innerXml: mpds[0]!.innerXml,
    selfClosing: false,
  };
  let periodDur = parseIsoDurationRational(readXmlAttr(activePeriod.attrs, 'duration'));
  if (periodDur === null) {
    const curStart = parseIsoDurationRationalAllowZero(readXmlAttr(activePeriod.attrs, 'start'));
    if (mpdDur !== null) {
      periodDur = curStart !== null ? subtractPositiveRational(mpdDur, curStart) : mpdDur;
    }
  }

  // Validate each <SegmentTemplate> strictly with its own tokenized attributes and own child <SegmentTimeline> (P2-3).
  const templates = elements.filter((el) => xmlLocalName(el.name) === 'segmenttemplate');
  for (const tmpl of templates) {
    if (!validateSegmentTemplateBlock(tmpl.attrs, tmpl.selfClosing ? '' : tmpl.innerXml, periodDur)) {
      return false;
    }
  }

  // Validate ALL <SegmentList> elements in this Period (A5).
  const segmentLists = elements.filter((el) => xmlLocalName(el.name) === 'segmentlist');
  for (const segList of segmentLists) {
    const listChildren = segList.innerXml.trim() ? scanXmlElements(segList.innerXml) : [];
    if (listChildren === null) return false;
    const segUrls = listChildren.filter((el) => xmlLocalName(el.name) === 'segmenturl');
    if (segUrls.length === 0 || segUrls.length > MAX_DASH_SEGMENTS) return false;
  }

  return true;
}

/** Validates decoded DASH XML from Tidal: must be a single-Period `<MPD>` with no `<ContentProtection>` and bounded timelines. */
export function isValidUnencryptedDashXml(xml: string): boolean {
  const trimmed = xml.trim();
  if (!trimmed) return false;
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

  abstract search(query: string, limit?: number, opts?: ZarzCallOptions): Promise<LosslessTrack[]>;
  abstract stream(trackId: string, opts?: ZarzCallOptions): Promise<LosslessStream | null>;

  /** True while the shared `api.zarz.moe` broker rate-limit cooldown is active. */
  isRateLimited(): boolean {
    return this.session.isRateLimited();
  }

  /** Remaining milliseconds of the shared `api.zarz.moe` broker cooldown, or 0 when clear. */
  rateLimitRemainingMs(): number {
    return this.session.rateLimitRemainingMs();
  }

  /** One-use download ticket bound to `${provider}:track:${resource.toLowerCase()}`. */
  protected async ticket(provider: 'tid' | 'qbz', resource: string, opts?: ZarzCallOptions): Promise<string> {
    const payload = await this.session.post(
      '/tickets',
      {
        capability: 'download_ticket',
        provider,
        resource_hash: sha256Hex(`${provider}:track:${resource.toLowerCase()}`),
      },
      {},
      opts,
    );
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

export interface TidalTokenEntry {
  readonly token: string;
  readonly expiresAtMs: number;
}

/**
 * Single-flight cache for Tidal's public client-credentials OAuth bearer token.
 * `reject(used)` clears the cache ONLY when the current cached token object is strictly
 * identical (`===`) to `used`, preventing a stale 401 from wiping a concurrently refreshed token.
 */
export class TidalTokenCache {
  private current: TidalTokenEntry | null = null;
  private tokenInFlight: Promise<TidalTokenEntry> | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  peek(): TidalTokenEntry | null {
    return this.current;
  }

  async get(fetchToken: () => Promise<{ token: string; lifetimeSec: number }>): Promise<TidalTokenEntry> {
    const cached = this.current;
    if (cached && cached.token && this.now() < cached.expiresAtMs) return cached;
    if (this.tokenInFlight) return this.tokenInFlight;

    this.tokenInFlight = (async () => {
      try {
        const rechecked = this.current;
        if (rechecked && rechecked.token && this.now() < rechecked.expiresAtMs) return rechecked;
        const { token, lifetimeSec } = await fetchToken();
        const trimmed = token.trim();
        if (!trimmed) throw new ZarzError('Tidal gave no access token');
        const ttlSec = Math.max(60, lifetimeSec - 60);
        const entry: TidalTokenEntry = {
          token: trimmed,
          expiresAtMs: this.now() + ttlSec * 1000,
        };
        this.current = entry;
        return entry;
      } finally {
        this.tokenInFlight = null;
      }
    })();

    return this.tokenInFlight;
  }

  /** Invalidates the cached token only if the currently cached entry is the exact [used] object. */
  reject(used: TidalTokenEntry): void {
    if (this.current === used) {
      this.current = null;
    }
  }

  clear(): void {
    this.current = null;
  }
}

export interface TidalProviderOptions extends LosslessProviderOptions {
  tokenCache?: TidalTokenCache;
}

/**
 * Built-in Tidal lossless provider (`tidal-web@1.2.5`).
 * Ported from Griffin-Desktop `LosslessProviders.kt` with inline Base64 DASH URI support for Shaka.
 */
export class TidalProvider extends BaseLosslessProvider {
  readonly id: LosslessProviderId = 'tidal';
  readonly label = 'Tidal';
  readonly appVersion = TIDAL_APP_VERSION;
  readonly tokenCache: TidalTokenCache;

  private static readonly API = 'https://tidal.com/v1';
  private static readonly TOKEN_URL = 'https://auth.tidal.com/v1/oauth2/token';
  private static readonly CLIENT_ID = 'txNoH4kkV41MfH25';
  private static readonly CLIENT_KEY = 'dQjy0MinCEvxi1O4UmxvxWnDjt4cgHBPw8ll6nYBk98=';

  constructor(options: TidalProviderOptions) {
    super(options);
    this.tokenCache = options.tokenCache ?? new TidalTokenCache(this.now);
  }

  private async accessToken(): Promise<TidalTokenEntry> {
    return this.tokenCache.get(async () => {
      const form = `client_id=${TidalProvider.CLIENT_ID}&client_secret=${urlEncoded(TidalProvider.CLIENT_KEY)}&grant_type=client_credentials`;
      const { status, json } = await this.httpJson(TidalProvider.TOKEN_URL, {
        method: 'POST',
        body: form,
        contentType: 'application/x-www-form-urlencoded',
      });
      if (!json) throw new ZarzError(`Tidal token request failed (HTTP ${status})`, { status });
      const accessToken = str(json, 'access_token').trim();
      if (!accessToken) throw new ZarzError('Tidal gave no access token');
      const lifetimeSec = intOrNull(json.expires_in) ?? 3600;
      return { token: accessToken, lifetimeSec };
    });
  }

  async search(query: string, limit = 10, _opts?: ZarzCallOptions): Promise<LosslessTrack[]> {
    if (this.session.isRefused()) return [];
    const used = await this.accessToken();
    const url =
      `${TidalProvider.API}/search/tracks?query=${urlEncoded(query)}&limit=${limit}&offset=0` +
      '&countryCode=US&locale=en_US&deviceType=BROWSER';
    const { status, json } = await this.httpJson(url, {
      headers: { Authorization: `Bearer ${used.token}` },
    });
    if (status === 401) {
      this.tokenCache.reject(used);
    }
    const items = json && Array.isArray(json.items) ? json.items : null;
    if (!items) throw new ZarzError(`Tidal search failed (HTTP ${status})`, { status });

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
      const isrc = str(track, 'isrc').trim();
      const coverUrl = cover ? `https://resources.tidal.com/images/${cover.replace(/-/g, '/')}/640x640.jpg` : null;

      tracks.push({
        id,
        title,
        artist,
        album,
        durationSec: intOrNull(track.duration),
        coverUrl,
        explicit: boolOrNull(track.explicit),
        ...(isrc ? { isrc } : {}),
      });
    }
    return tracks;
  }

  async stream(trackId: string, opts?: ZarzCallOptions): Promise<LosslessStream | null> {
    if (this.session.isRefused()) return null;
    const payload = await this.session.post(
      '/dl/tid',
      { id: trackId, quality: 'LOSSLESS' },
      async (attemptOpts) => ({ 'X-Zarz-Ticket': await this.ticket('tid', trackId, attemptOpts) }),
      opts,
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

/** What a Qobuz format id promises: a depth, and the lowest and highest rate it is used for. */
const QOBUZ_TIERS: Readonly<Record<string, { bits: number; lowestHz: number; highestHz: number }>> = {
  '6': { bits: 16, lowestHz: 44_100, highestHz: 48_000 },
  '7': { bits: 24, lowestHz: 44_100, highestHz: 96_000 },
  '27': { bits: 24, lowestHz: 96_000, highestHz: 192_000 },
};

/** Best quality the catalogue advertises for a track. */
type AdvertisedQuality = Pick<LosslessTrack, 'maxBitDepth' | 'maxSampleRateHz'>;

/**
 * What a Qobuz stream holds. The broker answers with the format id it served (`label`) and leaves
 * `bitDepth` and `sampleRateHz` out; stated, they win. The id is a range, so `advertised`, the best
 * the catalogue has of the track, narrows it. Neither may raise the other: a CD copy of a hi-res
 * track is a CD copy, and an id above what the catalogue has makes nothing 24-bit. Where they leave
 * a choice the lower figure is claimed, and an id not known here claims nothing.
 */
function qobuzFormat(
  label: string,
  bitDepth: number | null,
  sampleRateHz: number | null,
  advertised: AdvertisedQuality | undefined,
): LosslessStreamFormat {
  if (label === '5') return { codec: 'mp3', kbps: 320, bitDepth: null, sampleRateHz };
  const tier = Object.hasOwn(QOBUZ_TIERS, label) ? QOBUZ_TIERS[label] : undefined;
  if (!tier) return { codec: 'flac', kbps: null, bitDepth, sampleRateHz };
  const mostBits = advertised?.maxBitDepth ?? tier.bits;
  const mostHz = advertised?.maxSampleRateHz ?? null;
  const bits = Math.min(tier.bits, mostBits);
  let hz: number;
  if (mostHz !== null && mostBits <= tier.bits && mostHz <= tier.highestHz) hz = mostHz;
  else if (bits < 24) hz = 44_100;
  else if (mostHz === null) hz = tier.lowestHz;
  else {
    // Cut down to fit, a master stays in its own family: 192 kHz to 96, 176.4 to 88.2.
    hz = mostHz;
    while (hz > tier.highestHz) hz = Math.trunc(hz / 2);
  }
  return {
    codec: 'flac',
    kbps: null,
    bitDepth: bitDepth ?? bits,
    sampleRateHz: sampleRateHz ?? (bitDepth === null || bitDepth === bits ? hz : null),
  };
}

/** Qobuz states a rate in kHz in most places and in Hz in some. */
function hertzOrNull(stated: unknown): number | null {
  const rate = floatOrNull(stated);
  return rate !== null && rate > 0 ? Math.round(rate < 1000 ? rate * 1000 : rate) : null;
}

/** Search rows whose advertised quality is kept for `stream()`; well past what the renderer's own search cache holds. */
const MAX_ADVERTISED = 4_096;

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

  private readonly advertised = new Map<string, AdvertisedQuality>();

  private remember({ id, maxBitDepth, maxSampleRateHz }: LosslessTrack): void {
    this.advertised.delete(id);
    if (maxBitDepth == null && maxSampleRateHz == null) return;
    this.advertised.set(id, { maxBitDepth, maxSampleRateHz });
    const oldest = this.advertised.size > MAX_ADVERTISED ? this.advertised.keys().next().value : undefined;
    if (oldest !== undefined) this.advertised.delete(oldest);
  }

  async search(query: string, limit = 10, opts?: ZarzCallOptions): Promise<LosslessTrack[]> {
    if (this.session.isRefused()) return [];
    const params = `query=${urlEncoded(query)}&limit=${limit}&offset=0`;
    let body: JsonObj | null = null;

    try {
      body = await this.session.get(`/qbz/track/search?${params}&app_id=${QobuzProvider.APP_ID}`, opts);
    } catch (error) {
      // Never swallow VerificationRequiredError — propagate so session expiry is surfaced.
      if (error instanceof VerificationRequiredError) throw error;
      // Skip Qobuz public API fallback when refused or during an active broker rate-limit cooldown.
      if (this.session.isRefused()) return [];
      if ((error instanceof ZarzError && error.rateLimited) || this.isRateLimited()) throw error;
      body = null;
    }

    if (!body) {
      if (this.session.isRefused()) return [];
      if (this.isRateLimited()) {
        const secs = Math.ceil(this.rateLimitRemainingMs() / 1_000);
        throw new ZarzError(`Broker rate-limited (retry after ${secs}s)`, {
          status: 429,
          code: 'RATE_LIMITED',
          rateLimited: true,
          retryAfterSeconds: secs > 0 ? secs : undefined,
        });
      }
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

      const rawBitDepth = intOrNull(track.maximum_bit_depth);
      const maxBitDepth = rawBitDepth !== null && rawBitDepth > 0 ? rawBitDepth : null;
      const maxSampleRateHz = hertzOrNull(track.maximum_sampling_rate);
      const isrc = str(track, 'isrc').trim();

      tracks.push({
        id,
        title,
        artist,
        album,
        durationSec: intOrNull(track.duration),
        coverUrl,
        explicit: boolOrNull(track.parental_warning),
        ...(maxBitDepth !== null ? { maxBitDepth } : {}),
        ...(maxSampleRateHz !== null ? { maxSampleRateHz } : {}),
        ...(isrc ? { isrc } : {}),
      });
    }
    tracks.forEach((track) => this.remember(track));
    return tracks;
  }

  async stream(trackId: string, opts?: ZarzCallOptions): Promise<LosslessStream | null> {
    if (this.session.isRefused()) return null;
    const trackUrl = `https://open.qobuz.com/track/${trackId}`;
    // Qobuz tickets hash the full open.qobuz.com track URL, not the bare numeric id.
    const payload = await this.session.post(
      '/dl/qbz',
      {
        quality: 'hi-res-max',
        upload_to_r2: false,
        id: trackId,
        type: 'track',
        url: trackUrl,
      },
      async (attemptOpts) => ({ 'X-Zarz-Ticket': await this.ticket('qbz', trackUrl, attemptOpts) }),
      opts,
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

    const statedBits = intOrNull(payload.bit_depth ?? nested?.bit_depth);
    return {
      url,
      format: qobuzFormat(
        (str(payload, 'quality_label') || str(nested, 'quality_label')).trim(),
        statedBits !== null && statedBits > 0 ? statedBits : null,
        hertzOrNull(payload.sampling_rate ?? nested?.sampling_rate),
        this.advertised.get(trackId),
      ),
      transport: null,
    };
  }
}

export type LosslessProvider = TidalProvider | QobuzProvider;
