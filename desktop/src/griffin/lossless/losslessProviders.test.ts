import { afterEach, describe, expect, it, vi } from 'vitest';
import { QobuzProvider, TidalProvider, TidalTokenCache, isValidUnencryptedDashXml } from './losslessProviders';
import { BrokerThrottle, VerificationRequiredError, ZarzError, sha256Hex, sharedBrokerThrottle } from './zarzProtocol';
import { ZarzSession, type ZarzFetch, type ZarzSessionStorage } from './zarzSession';

function verifiedSession(
  appVersion: string,
  fetchImpl: ZarzFetch,
  now = () => Date.parse('2026-12-17T10:00:00.000Z'),
  throttle?: BrokerThrottle,
) {
  const storage: ZarzSessionStorage = {
    read: () =>
      JSON.stringify({
        install_id: 'inst_1',
        session_id: 'sess_1',
        session_secret: 'sec_1',
        expires_at: '2099-01-01T00:00:00.000Z',
      }),
    write: () => {},
  };
  return new ZarzSession({ appVersion, storage, fetchImpl, now, sleep: async () => {}, throttle });
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

describe('TidalProvider', () => {
  it('caches OAuth2 token with (expires_in - 60s, min 60s) and clears cache on 401', async () => {
    let nowMs = 1_000_000;
    let tokenCalls = 0;
    let searchCalls = 0;

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      if (url === 'https://auth.tidal.com/v1/oauth2/token') {
        tokenCalls++;
        // expires_in=30 should clamp TTL to minimum 60s
        return jsonResponse({ access_token: `tok_${tokenCalls}`, expires_in: 30 });
      }
      if (url.startsWith('https://tidal.com/v1/search/tracks')) {
        searchCalls++;
        const auth = (init.headers as Record<string, string>).Authorization;
        if (searchCalls === 2) {
          return jsonResponse({ status: 401 }, 401);
        }
        return jsonResponse({
          items: [
            {
              id: 101,
              title: 'Dramaturgy',
              version: 'Remastered',
              duration: 238,
              streamReady: true,
              explicit: true,
              isrc: 'JPAAA1700001',
              artists: [{ name: 'Eve' }, { name: 'Guest' }],
              album: { title: 'Bunka', cover: 'abcd-1234-ef56' },
            },
            {
              id: 102,
              title: 'Blocked',
              duration: 200,
              streamReady: false,
              artists: [{ name: 'Nobody' }],
            },
          ],
          authEcho: auth,
        });
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs);
    const tidal = new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

    const rows = await tidal.search('Dramaturgy', 10);
    expect(tokenCalls).toBe(1);
    expect(rows).toEqual([
      {
        id: '101',
        title: 'Dramaturgy (Remastered)',
        artist: 'Eve, Guest',
        album: 'Bunka',
        durationSec: 238,
        coverUrl: 'https://resources.tidal.com/images/abcd/1234/ef56/640x640.jpg',
        explicit: true,
        isrc: 'JPAAA1700001',
      },
    ]);

    // Still within clamped 60s TTL -> reuses cached token, gets 401 -> clears token
    nowMs += 45_000;
    await expect(tidal.search('Dramaturgy', 10)).rejects.toThrow(/HTTP 401/);
    expect(tokenCalls).toBe(1);

    // Next call must fetch a fresh token
    await tidal.search('Dramaturgy', 10);
    expect(tokenCalls).toBe(2);
  });

  it('rejects PREVIEW, parses BTS FLAC URL, converts DASH XML to inline data URI, and rejects ContentProtection', async () => {
    const ticketHashes: string[] = [];
    let manifestMode: 'preview' | 'bts' | 'dash' | 'drm' | 'invalid' = 'preview';

    const dashXml =
      '<?xml version="1.0"?><MPD mediaPresentationDuration="PT3M"><Period><AdaptationSet><Representation id="1" bandwidth="900000"><SegmentTemplate initialization="https://sp-ad-cf.audio.tidal.com/init.mp4" media="https://sp-ad-cf.audio.tidal.com/seg_$Number$.m4s" startNumber="1"><SegmentTimeline><S t="0" d="176400" r="1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    const drmXml = '<MPD><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></MPD>';

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      if (url.endsWith('/tickets')) {
        const body = JSON.parse(String(init.body)) as { provider: string; resource_hash: string };
        ticketHashes.push(`${body.provider}:${body.resource_hash}`);
        return jsonResponse({ ticket_id: 'tk_tid_1' });
      }
      if (url.endsWith('/dl/tid')) {
        expect((init.headers as Record<string, string>)['X-Zarz-Ticket']).toBe('tk_tid_1');
        if (manifestMode === 'preview') {
          return jsonResponse({ data: { assetPresentation: 'PREVIEW', manifest: Buffer.from('{}').toString('base64') } });
        }
        if (manifestMode === 'bts') {
          const bts = JSON.stringify({
            mimeType: 'audio/flac',
            urls: ['https://sp-pr-cf.audio.tidal.com/track.flac'],
          });
          return jsonResponse({
            data: {
              assetPresentation: 'FULL',
              sampleRate: 44100,
              bitDepth: 16,
              manifest: Buffer.from(bts, 'utf8').toString('base64'),
            },
          });
        }
        if (manifestMode === 'dash') {
          return jsonResponse({
            data: {
              assetPresentation: 'FULL',
              sampleRate: 44100,
              bitDepth: 16,
              manifest: Buffer.from(dashXml, 'utf8').toString('base64'),
            },
          });
        }
        if (manifestMode === 'drm') {
          return jsonResponse({
            data: {
              assetPresentation: 'FULL',
              manifest: Buffer.from(drmXml, 'utf8').toString('base64'),
            },
          });
        }
        return jsonResponse({
          data: {
            assetPresentation: 'FULL',
            manifest: Buffer.from('not-xml-at-all', 'utf8').toString('base64'),
          },
        });
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('tidal-web@1.2.5', fetchMock);
    const tidal = new TidalProvider({ session, fetchImpl: fetchMock });

    manifestMode = 'preview';
    expect(await tidal.stream('12345')).toBeNull();
    expect(ticketHashes[0]).toBe(`tid:${sha256Hex('tid:track:12345')}`);

    manifestMode = 'bts';
    const btsStream = await tidal.stream('12345');
    expect(btsStream).toEqual({
      url: 'https://sp-pr-cf.audio.tidal.com/track.flac',
      format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
      transport: null,
    });

    manifestMode = 'dash';
    const dashStream = await tidal.stream('12345');
    expect(dashStream?.transport).toBe('dash');
    expect(dashStream?.url.startsWith('data:application/dash+xml;base64,')).toBe(true);
    const decoded = Buffer.from(dashStream!.url.slice('data:application/dash+xml;base64,'.length), 'base64').toString('utf8');
    expect(decoded).toContain('<MPD');

    manifestMode = 'drm';
    expect(await tidal.stream('12345')).toBeNull();

    manifestMode = 'invalid';
    expect(await tidal.stream('12345')).toBeNull();
  });

  it('validates DASH negative r computability and rejects oversized repeat counts (P1-11)', () => {
    const validNegR =
      '<MPD mediaPresentationDuration="PT12S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="44100" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="176400" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(validNegR)).toBe(true);

    const validNegRWithNextT =
      '<MPD><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="44100" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="176400" r="-1"/><S t="529200" d="88200"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(validNegRWithNextT)).toBe(true);

    const uncomputableNegR =
      '<MPD><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="44100" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="176400" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(uncomputableNegR)).toBe(false);

    const oversizedR =
      '<MPD mediaPresentationDuration="PT3M"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="44100" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="176400" r="50000"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(oversizedR)).toBe(false);

    // A5: DASH-IF timing model with presentationTimeOffset (timescale=1, PTO=1, PT10S, t=0, d=2, r=-1 -> endTick=11 -> 6 segments)
    const ptoNegR =
      '<MPD mediaPresentationDuration="PT10S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="1" presentationTimeOffset="1" initialization="https://cdn/i.mp4" media="https://cdn/$Time$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(ptoNegR)).toBe(true);

    // A5: multi-period manifest with unknown period end must be rejected
    const multiPeriodUnknownEnd =
      '<MPD mediaPresentationDuration="PT20S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period><Period><AdaptationSet><Representation id="2"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="0"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(multiPeriodUnknownEnd)).toBe(false);

    // A5: multi-period manifest must be rejected even when both Periods declare explicit durations (P1-6)
    const multiPeriodKnownDur =
      '<MPD mediaPresentationDuration="PT20S"><Period duration="PT10S"><AdaptationSet><Representation id="1"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period><Period duration="PT10S"><AdaptationSet><Representation id="2"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(multiPeriodKnownDur)).toBe(false);

    // A5: fractional r=-1 retains floating-point precision until final Math.ceil (P1-6)
    // 10.4s at timescale=1, t=0, d=2 -> ceil(10.4/2) = 6 (valid)
    const fractionalValid =
      '<MPD mediaPresentationDuration="PT10.4S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(fractionalValid)).toBe(true);
    // 20000.4s at timescale=1, t=0, d=2 -> ceil(20000.4/2) = 10001 > MAX_DASH_SEGMENTS (10000) -> rejected!
    // (Premature Math.round(20000.4)=20000 would falsely yield 10000 and slip past the bound.)
    const fractionalExceedsLimit =
      '<MPD mediaPresentationDuration="PT20000.4S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(fractionalExceedsLimit)).toBe(false);

    // P2-3: self-closing <SegmentTemplate timescale="1" /> before a paired <SegmentTemplate timescale="1000"> must NOT mix timescale
    const mixedSelfClosingOversized =
      '<MPD mediaPresentationDuration="PT20S"><Period><AdaptationSet><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s" /><Representation id="1"><SegmentTemplate timescale="1000" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="1" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(mixedSelfClosingOversized)).toBe(false);

    const mixedSelfClosingBounded =
      '<MPD mediaPresentationDuration="PT10S"><Period><AdaptationSet><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s" /><Representation id="1"><SegmentTemplate timescale="1000" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2000" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(mixedSelfClosingBounded)).toBe(true);

    // A5: second AdaptationSet / Representation oversized timeline must NOT bypass Main check
    const secondRepOversized =
      '<MPD mediaPresentationDuration="PT10S"><Period><AdaptationSet><Representation id="1" bandwidth="128000"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="2"/></SegmentTimeline></SegmentTemplate></Representation><Representation id="2" bandwidth="1411000"><SegmentTemplate timescale="1" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="20000"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(secondRepOversized)).toBe(false);

    // A5: SegmentList over MAX_DASH_SEGMENTS must be rejected in Main as well
    const hugeSegUrls = Array.from({ length: 10_005 }, (_, i) => `<SegmentURL media="s${i}.m4s"/>`).join('');
    const oversizedSegList = `<MPD><Period><AdaptationSet><Representation id="1"><SegmentList><Initialization sourceURL="init.mp4"/>${hugeSegUrls}</SegmentList></Representation></AdaptationSet></Period></MPD>`;
    expect(isValidUnencryptedDashXml(oversizedSegList)).toBe(false);

    // P2-2: exact rational boundary avoids IEEE-754 overshoot:
    // PT4.4S at timescale=100, t=0, d=110, r=-1 -> 4 exact (valid)
    const exactBoundaryValid =
      '<MPD mediaPresentationDuration="PT4.4S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="100" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="110" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(exactBoundaryValid)).toBe(true);
    // PT4.4S at timescale=100000, t=0, d=44, r=-1 -> exact 10000 segments (4.4 * 100000 / 44 = 10000.000000000002 in IEEE-754!)
    // Exact rational math MUST accept 10000 instead of falsely ceiling to 10001!
    const exactMaxLimitBoundary =
      '<MPD mediaPresentationDuration="PT4.4S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate timescale="100000" initialization="https://cdn/i.mp4" media="https://cdn/$Number$.m4s"><SegmentTimeline><S t="0" d="44" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
    expect(isValidUnencryptedDashXml(exactMaxLimitBoundary)).toBe(true);

    // P2-3: attribute-like text inside another attribute's quoted value MUST NEVER be misread as an element attribute
    // media="seg-$Number$.m4s?timescale='1'" followed by real timescale="1000":
    // 11s * 1000 / 1 = 11000 > MAX_DASH_SEGMENTS -> MUST reject!
    const spoofedTimescaleDoubleQuoted =
      `<MPD mediaPresentationDuration="PT11S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate media="seg-$Number$.m4s?timescale='1'" timescale="1000" initialization="https://cdn/i.mp4"><SegmentTimeline><S t="0" d="1" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
    expect(isValidUnencryptedDashXml(spoofedTimescaleDoubleQuoted)).toBe(false);

    // Single-quoted outer media containing double-quoted timescale="1" followed by real timescale='1000' -> MUST reject!
    const spoofedTimescaleSingleQuoted =
      `<MPD mediaPresentationDuration="PT11S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate media='seg-$Number$.m4s?timescale="1"' timescale='1000' initialization='https://cdn/i.mp4'><SegmentTimeline><S t='0' d='1' r='-1'/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
    expect(isValidUnencryptedDashXml(spoofedTimescaleSingleQuoted)).toBe(false);

    // Conversely, spoofed huge timescale inside media="..." with real timescale="1" (11 segments) -> MUST accept!
    const spoofedHugeTimescaleInsideMedia =
      `<MPD mediaPresentationDuration="PT11S"><Period><AdaptationSet><Representation id="1"><SegmentTemplate media="seg-$Number$.m4s?timescale='100000'" timescale="1" initialization="https://cdn/i.mp4"><SegmentTimeline><S t="0" d="1" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
    expect(isValidUnencryptedDashXml(spoofedHugeTimescaleInsideMedia)).toBe(true);
  });
});

describe('QobuzProvider', () => {
  it('uses signed search, falls back to widget API on non-auth failure, and propagates VerificationRequiredError', async () => {
    let signedMode: 'ok' | 'fail500' | 'expired' = 'ok';
    const seenUrls: string[] = [];

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      seenUrls.push(url);
      if (url.includes('/v2/qbz/track/search')) {
        if (signedMode === 'expired') {
          return jsonResponse({ code: 'SESSION_INVALID' }, 401);
        }
        if (signedMode === 'fail500') {
          return jsonResponse({ error: 'upstream error' }, 500);
        }
        return jsonResponse({
          tracks: {
            items: [
              {
                id: 555,
                title: 'Through the Night',
                version: '24-Bit',
                duration: 253,
                streamable: true,
                parental_warning: false,
                performer: { name: 'IU' },
                album: { title: 'Palette', image: { large: 'https://static.qobuz.com/cover.jpg' } },
              },
              { id: 556, title: 'Unstreamable', streamable: false },
            ],
          },
        });
      }
      if (url.startsWith('https://www.qobuz.com/api.json/0.2/track/search')) {
        expect((init.headers as Record<string, string>)['X-App-Id']).toBe('735532640');
        return jsonResponse({
          tracks: {
            items: [
              {
                id: 777,
                title: 'Widget Result',
                duration: 200,
                streamable: true,
                album: { title: 'Widget Album', artist: { name: 'Fallback Artist' } },
              },
            ],
          },
        });
      }
      if (url.includes('/bootstrap?')) {
        return jsonResponse({ challenge_url: 'https://api.zarz.moe/v2/challenge?id=ch_qbz_expired' });
      }
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({ code: 'SESSION_INVALID' }, 401);
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('qobuz-web@1.2.21', fetchMock);
    const qobuz = new QobuzProvider({ session, fetchImpl: fetchMock });

    signedMode = 'ok';
    const signedRows = await qobuz.search('Through the Night', 10);
    expect(signedRows).toHaveLength(1);
    expect(signedRows[0]).toEqual({
      id: '555',
      title: 'Through the Night (24-Bit)',
      artist: 'IU',
      album: 'Palette',
      durationSec: 253,
      coverUrl: 'https://static.qobuz.com/cover.jpg',
      explicit: false,
    });

    signedMode = 'fail500';
    const fallbackRows = await qobuz.search('Widget Result', 5);
    expect(fallbackRows).toHaveLength(1);
    expect(fallbackRows[0]?.id).toBe('777');
    expect(fallbackRows[0]?.artist).toBe('Fallback Artist');
    // Missing parental_warning must be preserved as null (unknown), not coerced to false (P1-8)
    expect(fallbackRows[0]?.explicit).toBeNull();

    signedMode = 'expired';
    const beforeExpired = seenUrls.length;
    await expect(qobuz.search('Should Propagate', 5)).rejects.toBeInstanceOf(VerificationRequiredError);
    // Must NOT fall back to widget API when VerificationRequiredError is thrown
    expect(seenUrls.slice(beforeExpired).some((u) => u.includes('www.qobuz.com'))).toBe(false);
    expect(seenUrls.slice(beforeExpired)[0]).toContain('/v2/qbz/track/search');
  });

  it('hashes full open.qobuz.com track URL for ticket and normalizes kHz sample rates to Hz', async () => {
    let seenTicketHash = '';
    let seenBody: Record<string, unknown> = {};
    let rateValue: number = 96;
    let urlLayout: 'top' | 'nested' = 'nested';

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      if (url.endsWith('/tickets')) {
        const body = JSON.parse(String(init.body)) as { resource_hash: string };
        seenTicketHash = body.resource_hash;
        return jsonResponse({ ticket: 'tk_qbz_1' });
      }
      if (url.endsWith('/dl/qbz')) {
        seenBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (urlLayout === 'nested') {
          return jsonResponse({
            data: {
              download_url: 'https://streaming-qobuz-std.akamaized.net/track.flac',
              sampling_rate: rateValue,
              bit_depth: 24,
            },
          });
        }
        return jsonResponse({
          link: 'https://streaming-qobuz-std.akamaized.net/track44.flac',
          sampling_rate: rateValue,
          bit_depth: 16,
        });
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('qobuz-web@1.2.21', fetchMock);
    const qobuz = new QobuzProvider({ session, fetchImpl: fetchMock });

    const hiRes = await qobuz.stream('987654');
    expect(seenTicketHash).toBe(sha256Hex('qbz:track:https://open.qobuz.com/track/987654'));
    expect(seenBody).toEqual({
      quality: 'hi-res-max',
      upload_to_r2: false,
      id: '987654',
      type: 'track',
      url: 'https://open.qobuz.com/track/987654',
    });
    expect(hiRes).toEqual({
      url: 'https://streaming-qobuz-std.akamaized.net/track.flac',
      format: { codec: 'flac', kbps: null, bitDepth: 24, sampleRateHz: 96000 },
      transport: null,
    });

    // Already-Hz value stays Hz
    urlLayout = 'top';
    rateValue = 44100;
    const cdQuality = await qobuz.stream('111222');
    expect(cdQuality?.format.sampleRateHz).toBe(44100);
    expect(cdQuality?.url).toBe('https://streaming-qobuz-std.akamaized.net/track44.flac');
  });

  it('parses Qobuz maximum_bit_depth and maximum_sampling_rate metadata in search rows', async () => {
    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url.includes('/v2/qbz/track/search')) {
        return jsonResponse({
          tracks: {
            items: [
              {
                id: 1,
                title: 'Hi-Res 96',
                duration: 210,
                streamable: true,
                maximum_bit_depth: 24,
                maximum_sampling_rate: 96,
                isrc: 'USAAA1300001',
                performer: { name: 'Artist' },
              },
              {
                id: 2,
                title: 'CD Fractional',
                duration: 210,
                streamable: true,
                maximum_bit_depth: '16',
                maximum_sampling_rate: '44.1',
                performer: { name: 'Artist' },
              },
              {
                id: 3,
                title: 'Already Hz',
                duration: 210,
                streamable: true,
                maximum_bit_depth: 24,
                maximum_sampling_rate: 48000,
                performer: { name: 'Artist' },
              },
              {
                id: 4,
                title: 'Invalid Meta',
                duration: 210,
                streamable: true,
                maximum_bit_depth: 0,
                maximum_sampling_rate: -1,
                performer: { name: 'Artist' },
              },
            ],
          },
        });
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('qobuz-web@1.2.21', fetchMock);
    const qobuz = new QobuzProvider({ session, fetchImpl: fetchMock });
    const rows = await qobuz.search('Artist', 10);

    expect(rows.map((r) => ({ id: r.id, maxBitDepth: r.maxBitDepth, maxSampleRateHz: r.maxSampleRateHz }))).toEqual([
      { id: '1', maxBitDepth: 24, maxSampleRateHz: 96000 },
      { id: '2', maxBitDepth: 16, maxSampleRateHz: 44100 },
      { id: '3', maxBitDepth: 24, maxSampleRateHz: 48000 },
      { id: '4', maxBitDepth: undefined, maxSampleRateHz: undefined },
    ]);
    expect(rows.map((r) => r.isrc)).toEqual(['USAAA1300001', undefined, undefined, undefined]);
  });

  // The broker states a format id (`quality_label`) and no bit depth or sample rate. The same table is
  // held against the Android app in its `QobuzStreamFormatTest`.
  describe('Qobuz stream resolution', () => {
    type Answer = Record<string, unknown>;
    const flac = (bitDepth: number | null, sampleRateHz: number | null) => ({ codec: 'flac', kbps: null, bitDepth, sampleRateHz });

    function qobuzWith(bits: number | null, khz: number | null, answer: Answer) {
      const fetchMock = vi.fn<ZarzFetch>(async (url) => {
        if (url.includes('/v2/qbz/track/search')) {
          const row = {
            id: 1, title: 'Midnight City', duration: 243, streamable: true, performer: { name: 'M83' },
            ...(bits === null ? {} : { maximum_bit_depth: bits }),
            ...(khz === null ? {} : { maximum_sampling_rate: khz }),
          };
          return jsonResponse({ tracks: { items: [row] } });
        }
        if (url.endsWith('/tickets')) return jsonResponse({ ticket: 't' });
        return jsonResponse({ success: true, download_url: 'https://cdn.qobuz.test/1.flac', ...answer });
      });
      return new QobuzProvider({ session: verifiedSession('qobuz-web@1.2.21', fetchMock), fetchImpl: fetchMock });
    }

    const label = (id: unknown): Answer => ({ quality_label: id });
    const stated: Answer = { bit_depth: 24, sampling_rate: 44.1 };

    it.each<[string, number | null, number | null, Answer, unknown]>([
      // Each of these was seen from the broker, with a file header to match.
      ['24/192', 24, 192, label('27'), flac(24, 192_000)],
      ['24/176.4', 24, 176.4, label('27'), flac(24, 176_400)],
      ['24/96', 24, 96, label('7'), flac(24, 96_000)],
      ['24/88.2', 24, 88.2, label('7'), flac(24, 88_200)],
      ['24/48', 24, 48, label('7'), flac(24, 48_000)],
      ['24/44.1', 24, 44.1, label('7'), flac(24, 44_100)],
      ['16/44.1', 16, 44.1, label('6'), flac(16, 44_100)],
      ['a label that is a number', 24, 96, label(7), flac(24, 96_000)],
      ['a nested answer', 24, 96, { data: label('7') }, flac(24, 96_000)],
      // The search cannot raise a label.
      ['a cd copy of a hi-res track', 24, 96, label('6'), flac(16, 44_100)],
      ['a cd copy, depth unsaid', null, 96, label('6'), flac(16, 44_100)],
      ['7 stops at 96 kHz', 24, 192, label('7'), flac(24, 96_000)],
      ['7 stops in the same rate family', 24, 176.4, label('7'), flac(24, 88_200)],
      // A label never makes a 16-bit track 24-bit.
      ['16-bit under 27', 16, 44.1, label('27'), flac(16, 44_100)],
      ['16-bit under 7', 16, 44.1, label('7'), flac(16, 44_100)],
      ['16-bit under 27, rate unsaid', 16, null, label('27'), flac(16, 44_100)],
      // Without the search's word only what the label guarantees is claimed.
      ['6 alone', null, null, label('6'), flac(16, 44_100)],
      ['7 alone', null, null, label('7'), flac(24, 44_100)],
      ['27 alone', null, null, label('27'), flac(24, 96_000)],
      ['7 with a depth alone', 24, null, label('7'), flac(24, 44_100)],
      ['mp3', 24, 96, label('5'), { codec: 'mp3', kbps: 320, bitDepth: null, sampleRateHz: null }],
      // Nothing known said, nothing claimed.
      ['no label', 24, 96, {}, flac(null, null)],
      ['a word for a label', 24, 96, label('hi-res-max'), flac(null, null)],
      ['an unknown label', 24, 96, label('99'), flac(null, null)],
      ['a null label', 24, 96, label(null), flac(null, null)],
      // A stated depth and rate outrank the label.
      ['stated under 27', 24, 192, { ...stated, ...label('27') }, flac(24, 44_100)],
      ['stated over 6', 16, 44.1, { ...stated, ...label('6') }, flac(24, 44_100)],
      ['a stated depth keeps no rate it does not fit', 24, 192, { bit_depth: 16, ...label('27') }, flac(16, null)],
      ['empty fields are no statement', 24, 96, { bit_depth: 0, sampling_rate: null, ...label('7') }, flac(24, 96_000)],
    ])('describes %s', async (_name, bits, khz, answer, expected) => {
      const qobuz = qobuzWith(bits, khz, answer);
      await qobuz.search('Midnight City M83', 10);
      expect((await qobuz.stream('1'))?.format).toEqual(expected);
    });

    it('claims only what the label guarantees for a track it never searched', async () => {
      expect((await qobuzWith(24, 192, label('7')).stream('1'))?.format).toEqual(flac(24, 44_100));
    });
  });

  it('distinguishes explicit=true, explicit=false, and missing explicit=null on Tidal search (P1-8)', async () => {
    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url === 'https://auth.tidal.com/v1/oauth2/token') {
        return jsonResponse({ access_token: 'tok_exp', expires_in: 3600 });
      }
      if (url.startsWith('https://tidal.com/v1/search/tracks')) {
        return jsonResponse({
          items: [
            { id: 1, title: 'Exp', duration: 180, streamReady: true, explicit: true, artists: [{ name: 'A' }] },
            { id: 2, title: 'Clean', duration: 180, streamReady: true, explicit: false, artists: [{ name: 'A' }] },
            { id: 3, title: 'Unknown', duration: 180, streamReady: true, artists: [{ name: 'A' }] },
          ],
        });
      }
      return jsonResponse({}, 404);
    });
    const session = verifiedSession('tidal-web@1.2.5', fetchMock);
    const tidal = new TidalProvider({ session, fetchImpl: fetchMock });
    const rows = await tidal.search('Exp', 10);
    expect(rows.map((r) => ({ id: r.id, explicit: r.explicit }))).toEqual([
      { id: '1', explicit: true },
      { id: '2', explicit: false },
      { id: '3', explicit: null },
    ]);
  });

  afterEach(() => {
    sharedBrokerThrottle.reset(true);
  });

  it('sends Mornye/$appVersion to api.zarz.moe broker and Mornye/5.5.1 to Tidal/Qobuz catalogue APIs', async () => {
    const observed: Array<{ url: string; ua: string }> = [];
    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      observed.push({ url, ua: (init.headers as Record<string, string>)['User-Agent'] ?? '' });
      if (url === 'https://auth.tidal.com/v1/oauth2/token') {
        return jsonResponse({ access_token: 'tok_ua', expires_in: 3600 });
      }
      if (url.startsWith('https://tidal.com/v1/search/tracks')) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith('/tickets')) {
        return jsonResponse({ ticket_id: 'tk_ua' });
      }
      if (url.endsWith('/dl/tid')) {
        return jsonResponse({
          data: {
            assetPresentation: 'FULL',
            manifest: Buffer.from(JSON.stringify({ urls: ['https://cdn.tidal/a.flac'] })).toString('base64'),
          },
        });
      }
      if (url.includes('/v2/qbz/track/search')) {
        return jsonResponse({ error: 'force fallback' }, 500);
      }
      if (url.startsWith('https://www.qobuz.com/api.json/0.2/track/search')) {
        return jsonResponse({ tracks: { items: [] } });
      }
      return jsonResponse({}, 404);
    });

    const now = () => Date.parse('2026-12-18T10:00:00.000Z');
    const throttle = new BrokerThrottle({ nowMs: now });
    const tidal = new TidalProvider({ session: verifiedSession('tidal-web@1.2.5', fetchMock, now, throttle), fetchImpl: fetchMock, now });
    const qobuz = new QobuzProvider({ session: verifiedSession('qobuz-web@1.2.21', fetchMock, now, throttle), fetchImpl: fetchMock, now });

    await tidal.search('test', 5);
    await tidal.stream('123');
    await qobuz.search('test', 5);

    const byHost = (substr: string) => observed.filter((o) => o.url.includes(substr)).map((o) => o.ua);
    expect(byHost('auth.tidal.com')).toEqual(['Mornye/5.5.1']);
    expect(byHost('tidal.com/v1/search')).toEqual(['Mornye/5.5.1']);
    expect(byHost('www.qobuz.com')).toEqual(['Mornye/5.5.1']);
    expect(byHost('/v2/tickets')).toEqual(['Mornye/tidal-web@1.2.5']);
    expect(byHost('/v2/dl/tid')).toEqual(['Mornye/tidal-web@1.2.5']);
    expect(byHost('/v2/qbz/track/search')).toEqual(['Mornye/qobuz-web@1.2.21']);
  });

  it('exposes isRateLimited()/rateLimitRemainingMs() and skips Qobuz public API fallback during broker 429 cooldown', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const throttle = new BrokerThrottle({ nowMs: () => nowMs });
    const publicFallbackCalled = vi.fn();

    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url.startsWith('https://www.qobuz.com/')) {
        publicFallbackCalled();
        return jsonResponse({ tracks: { items: [] } });
      }
      if (url.includes('/v2/qbz/track/search')) {
        return jsonResponse({ code: 'RATE_LIMITED' }, 429, { 'Retry-After': '60' });
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('qobuz-web@1.2.21', fetchMock, () => nowMs, throttle);
    const qobuz = new QobuzProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

    expect(qobuz.isRateLimited()).toBe(false);
    expect(qobuz.rateLimitRemainingMs()).toBe(0);

    await expect(qobuz.search('rate limited', 5)).rejects.toMatchObject({
      name: 'ZarzError',
      status: 429,
      rateLimited: true,
    });
    expect(publicFallbackCalled).not.toHaveBeenCalled();
    expect(qobuz.isRateLimited()).toBe(true);
    expect(qobuz.rateLimitRemainingMs()).toBe(60_000);
  });

  it('TidalTokenCache.reject(used) only invalidates exact matching token object and preserves single-flight', async () => {
    let nowMs = 1_000_000;
    const cache = new TidalTokenCache(() => nowMs);

    // Single-flight deduplicates concurrent fetches
    let fetchCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const fetchToken = async () => {
      fetchCount++;
      const n = fetchCount;
      if (n === 1) await firstGate;
      return { token: `tok_${n}`, lifetimeSec: 3600 };
    };

    const p1 = cache.get(fetchToken);
    const p2 = cache.get(fetchToken);
    releaseFirst();
    const [entry1, entry2] = await Promise.all([p1, p2]);
    expect(fetchCount).toBe(1);
    expect(entry1).toBe(entry2);

    // Simulate token expiry and refresh to a newer token entry
    nowMs += 4_000_000;
    const newer = await cache.get(fetchToken);
    expect(fetchCount).toBe(2);
    expect(newer).not.toBe(entry1);

    // Late 401 from entry1 MUST NOT wipe newer cached token object!
    cache.reject(entry1);
    expect(cache.peek()).toBe(newer);

    // Rejecting the exact current token object clears cache
    cache.reject(newer);
    expect(cache.peek()).toBeNull();
  });
});

describe('Per-attempt fresh download tickets (Tidal & Qobuz)', () => {
  afterEach(() => {
    sharedBrokerThrottle.reset(true);
  });

  function makeDownloadSuccess(provider: 'tidal' | 'qobuz'): Response {
    if (provider === 'tidal') {
      const bts = JSON.stringify({ mimeType: 'audio/flac', urls: ['https://cdn.tidal.test/ok.flac'] });
      return jsonResponse({
        data: {
          assetPresentation: 'FULL',
          sampleRate: 44100,
          bitDepth: 16,
          manifest: Buffer.from(bts, 'utf8').toString('base64'),
        },
      });
    }
    return jsonResponse({
      data: {
        download_url: 'https://cdn.qobuz.test/ok.flac',
        sampling_rate: 96,
        bit_depth: 24,
      },
    });
  }

  for (const providerId of ['tidal', 'qobuz'] as const) {
    const dlPath = providerId === 'tidal' ? '/dl/tid' : '/dl/qbz';
    const appVersion = providerId === 'tidal' ? 'tidal-web@1.2.5' : 'qobuz-web@1.2.21';

    for (const scenario of ['401', '428', '429', '503'] as const) {
      it(`${providerId}: mints a fresh ticket on ${scenario} retry against a strict single-use fake broker`, async () => {
        let nowMs = Date.parse('2026-12-22T10:00:00.000Z');
        const throttle = new BrokerThrottle({
          nowMs: () => nowMs,
          sleepMs: async (ms) => {
            nowMs += ms;
          },
        });
        let ticketSeq = 0;
        const usedTickets = new Set<string>();
        const dlTickets: string[] = [];
        let dlAttempts = 0;
        let refreshCalls = 0;
        let bootstrapCalls = 0;

        const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
          const headers = (init.headers ?? {}) as Record<string, string>;
          if (url.endsWith('/session/refresh')) {
            refreshCalls++;
            return jsonResponse({
              session_id: 'sess_refreshed',
              session_secret: 'sec_refreshed',
              expires_at: '2099-06-01T00:00:00.000Z',
            });
          }
          if (url.includes('/bootstrap?')) {
            bootstrapCalls++;
            return jsonResponse({
              session_id: 'sess_rebootstrapped',
              session_secret: 'sec_rebootstrapped',
              expires_at: '2099-06-01T00:00:00.000Z',
            });
          }
          if (url.endsWith('/tickets')) {
            ticketSeq++;
            return jsonResponse({ ticket_id: `tk_${providerId}_${scenario}_${ticketSeq}` });
          }
          if (url.endsWith(dlPath)) {
            const tk = headers['X-Zarz-Ticket'] ?? '';
            if (!tk || usedTickets.has(tk)) {
              return jsonResponse({ origin: 'gateway', code: 'INVALID_TICKET', error: 'reused' }, 400);
            }
            usedTickets.add(tk);
            dlTickets.push(tk);
            dlAttempts++;
            if (dlAttempts === 1) {
              if (scenario === '401') {
                return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
              }
              if (scenario === '428') {
                return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
              }
              if (scenario === '429') {
                return jsonResponse({ code: 'RATE_LIMITED', retry_after_seconds: 1 }, 429);
              }
              return jsonResponse({ origin: 'provider', code: 'PROVIDER_UNAVAILABLE' }, 503);
            }
            return makeDownloadSuccess(providerId);
          }
          return jsonResponse({}, 404);
        });

        const session = verifiedSession(appVersion, fetchMock, () => nowMs, throttle);
        const lostSpy = vi.fn();
        session.onLost(lostSpy);
        const provider =
          providerId === 'tidal'
            ? new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs })
            : new QobuzProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

        const stream = await provider.stream('123456');
        expect(stream?.url).toContain('.flac');
        expect(dlAttempts).toBe(2);
        expect(dlTickets).toHaveLength(2);
        expect(dlTickets[0]).not.toBe(dlTickets[1]);
        expect(session.verified).toBe(true);
        expect(lostSpy).not.toHaveBeenCalled();

        if (scenario === '401') {
          expect(refreshCalls).toBe(1);
          expect(bootstrapCalls).toBe(0);
        } else if (scenario === '428') {
          // 428 goes straight to silent /bootstrap instead of calling /session/refresh
          expect(refreshCalls).toBe(0);
          expect(bootstrapCalls).toBe(1);
        }
      });
    }
  }

  it('keeps the good session when 428 re-bootstrap fails for a network reason, and drops it only on a real challenge', async () => {
    const nowMs = Date.parse('2026-12-22T10:00:00.000Z');
    let bootstrapMode: 'network' | 'challenge' = 'network';
    let ticketSeq = 0;

    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/tickets')) {
        return jsonResponse({ ticket_id: `tk_net_${++ticketSeq}` });
      }
      if (url.endsWith('/dl/tid')) {
        return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
      }
      if (url.includes('/bootstrap?')) {
        if (bootstrapMode === 'network') {
          throw new TypeError('fetch failed: ECONNRESET');
        }
        return jsonResponse({ challenge_url: 'https://api.zarz.moe/v2/challenge?id=ch_real' });
      }
      return jsonResponse({}, 404);
    });

    const session = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, new BrokerThrottle({ nowMs: () => nowMs }));
    const lostSpy = vi.fn();
    session.onLost(lostSpy);
    const tidal = new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

    // Network failure during silent re-bootstrap keeps the session intact
    await expect(tidal.stream('42')).rejects.toThrow(/ECONNRESET/);
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(lostSpy).not.toHaveBeenCalled();

    // Real challenge drops the session and surfaces VerificationRequiredError with challenge URL
    bootstrapMode = 'challenge';
    const session2 = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, new BrokerThrottle({ nowMs: () => nowMs }));
    const lostSpy2 = vi.fn();
    session2.onLost(lostSpy2);
    const tidal2 = new TidalProvider({ session: session2, fetchImpl: fetchMock, now: () => nowMs });

    await expect(tidal2.stream('42')).rejects.toMatchObject({
      name: 'VerificationRequiredError',
      url: 'https://api.zarz.moe/v2/challenge?id=ch_real',
    });
    expect(session2.verified).toBe(false);
    expect(session2.expired).toBe(true);
    expect(lostSpy2).toHaveBeenCalledTimes(1);
  });

  it('surfaces a failed /tickets error without dropping a good session, honours AbortSignal, and bounds broker calls under 429', async () => {
    let nowMs = Date.parse('2026-12-22T10:00:00.000Z');
    const throttle = new BrokerThrottle({
      nowMs: () => nowMs,
      sleepMs: async (ms) => {
        nowMs += ms;
      },
    });

    // 1) Failed /tickets surfaces its own ZarzError and preserves the session
    const failTicketFetch = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/tickets')) {
        return jsonResponse({ code: 'INTERNAL_ERROR' }, 500);
      }
      return jsonResponse({}, 404);
    });
    const sess1 = verifiedSession('tidal-web@1.2.5', failTicketFetch, () => nowMs, throttle);
    const lost1 = vi.fn();
    sess1.onLost(lost1);
    const tidal1 = new TidalProvider({ session: sess1, fetchImpl: failTicketFetch, now: () => nowMs });

    await expect(tidal1.stream('77')).rejects.toMatchObject({
      name: 'ZarzError',
      status: 500,
    });
    expect(sess1.verified).toBe(true);
    expect(lost1).not.toHaveBeenCalled();

    // 2) AbortSignal stops stream() before hitting /tickets
    const aborted = new AbortController();
    aborted.abort();
    const abortCallsBefore = failTicketFetch.mock.calls.length;
    await expect(tidal1.stream('77', { signal: aborted.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(failTicketFetch.mock.calls.length).toBe(abortCallsBefore);

    // 3) Repeated short 429s across /tickets and /dl/qbz stay strictly bounded by BROKER_MAX_RATE_LIMIT_RETRIES (2)
    let brokerCalls = 0;
    let ticketCount = 0;
    const storm429Fetch = vi.fn<ZarzFetch>(async (url) => {
      brokerCalls++;
      if (url.endsWith('/tickets')) {
        ticketCount++;
        // Alternate: first ticket succeeds, subsequent tickets return short 429
        if (ticketCount === 1) return jsonResponse({ ticket_id: 'tk_storm_1' });
        return jsonResponse({ code: 'RATE_LIMITED', retry_after_seconds: 1 }, 429);
      }
      if (url.endsWith('/dl/qbz')) {
        return jsonResponse({ code: 'RATE_LIMITED', retry_after_seconds: 1 }, 429);
      }
      return jsonResponse({}, 404);
    });
    const sess2 = verifiedSession('qobuz-web@1.2.21', storm429Fetch, () => nowMs, throttle);
    const qobuz2 = new QobuzProvider({ session: sess2, fetchImpl: storm429Fetch, now: () => nowMs });

    await expect(qobuz2.stream('88')).rejects.toMatchObject({
      name: 'ZarzError',
      status: 429,
      rateLimited: true,
    });
    // Expected: /tickets (200) -> /dl/qbz (429 #1, retry 1) -> /tickets (429 #2, retry 2) -> /tickets (429 #3, fail-fast) = 4 calls total
    expect(brokerCalls).toBe(4);
    expect(sess2.verified).toBe(true);
  });

  it('treats non-challenge/non-rejection bootstrap replies (403 HTML, 3xx, 404) as transient with cooldown while real rejections drop the session (P2-4)', async () => {
    const cases: Array<{ label: string; reply: () => Response }> = [
      {
        label: '403 HTML',
        reply: () => new Response('<html><body>Access Denied</body></html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
      },
      {
        label: '302 captive portal',
        reply: () => new Response('', { status: 302, headers: { Location: 'http://captive.local/login' } }),
      },
      {
        label: '404 transient',
        reply: () => jsonResponse({ error: 'not found' }, 404),
      },
    ];

    for (const c of cases) {
      let nowMs = Date.parse('2026-12-22T12:00:00.000Z');
      let ticketSeq = 0;
      let bootstrapCalls = 0;
      const fetchMock = vi.fn<ZarzFetch>(async (url) => {
        if (url.endsWith('/tickets')) return jsonResponse({ ticket_id: `tk_${++ticketSeq}` });
        if (url.endsWith('/dl/tid')) return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
        if (url.includes('/bootstrap?')) {
          bootstrapCalls++;
          return c.reply();
        }
        return jsonResponse({}, 404);
      });

      const session = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, new BrokerThrottle({ nowMs: () => nowMs }));
      const lostSpy = vi.fn();
      session.onLost(lostSpy);
      const tidal = new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

      await expect(tidal.stream('42')).rejects.toBeInstanceOf(ZarzError);
      expect(bootstrapCalls).toBe(1);
      expect(session.verified).toBe(true);
      expect(session.expired).toBe(false);
      expect(lostSpy).not.toHaveBeenCalled();

      // Immediate follow-up hits bootstrap cooldown (no second /bootstrap call) and still keeps session.
      await expect(tidal.stream('42')).rejects.toBeInstanceOf(ZarzError);
      expect(bootstrapCalls).toBe(1);
      expect(session.verified).toBe(true);
    }

    // Explicit broker session rejection on /bootstrap (428 VERIFY_REQUIRED) MUST still drop the session.
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    let tk = 0;
    const rejectFetch = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/tickets')) return jsonResponse({ ticket_id: `tk_rej_${++tk}` });
      if (url.endsWith('/dl/tid')) return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
      if (url.includes('/bootstrap?')) return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
      return jsonResponse({}, 404);
    });
    const rejSession = verifiedSession('tidal-web@1.2.5', rejectFetch, () => nowMs, new BrokerThrottle({ nowMs: () => nowMs }));
    const rejLost = vi.fn();
    rejSession.onLost(rejLost);
    const rejTidal = new TidalProvider({ session: rejSession, fetchImpl: rejectFetch, now: () => nowMs });

    await expect(rejTidal.stream('42')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(rejSession.verified).toBe(false);
    expect(rejSession.expired).toBe(true);
    expect(rejLost).toHaveBeenCalledTimes(1);
  });

  it('re-mints ticket when session credentials rotate between /tickets and /dl signing so both share one session (P3-1)', async () => {
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const throttle = new BrokerThrottle({ nowMs: () => nowMs });
    let ticketSeq = 0;
    const ticketOwners = new Map<string, string>();
    const dlSeen: Array<{ session: string; ticket: string }> = [];
    let sessionRef!: ZarzSession;

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const sessId = headers['X-Zarz-Session'] ?? '';
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({
          session_id: 'sess_rotated_p31',
          session_secret: 'sec_rotated_p31',
          expires_at: '2099-06-01T00:00:00.000Z',
        });
      }
      if (url.endsWith('/tickets')) {
        const ticketId = `tk_p31_${++ticketSeq}_${sessId}`;
        ticketOwners.set(ticketId, sessId);
        // Simulate concurrent refresh rotating credentials right as the first /tickets finishes.
        if (ticketSeq === 1) {
          void sessionRef.renewNow();
        }
        return jsonResponse({ ticket_id: ticketId });
      }
      if (url.endsWith('/dl/tid')) {
        const ticket = headers['X-Zarz-Ticket'] ?? '';
        dlSeen.push({ session: sessId, ticket });
        if (ticketOwners.get(ticket) !== sessId) {
          return jsonResponse({ origin: 'gateway', code: 'INVALID_TICKET' }, 400);
        }
        return makeDownloadSuccess('tidal');
      }
      return jsonResponse({}, 404);
    });

    sessionRef = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, throttle);
    const tidal = new TidalProvider({ session: sessionRef, fetchImpl: fetchMock, now: () => nowMs });

    const stream = await tidal.stream('999');
    expect(stream?.url).toContain('.flac');
    // First ticket (minted under sess_1) must NEVER be sent signed with sess_rotated_p31!
    expect(ticketSeq).toBe(2);
    expect(dlSeen).toEqual([{ session: 'sess_rotated_p31', ticket: 'tk_p31_2_sess_rotated_p31' }]);
  });

  it('drops session after 3 consecutive JSON 4xx or empty/malformed 2xx bootstrap replies, never counting HTML/3xx/429/5xx/network and resetting on success (R-3)', async () => {
    // 1) 3 consecutive JSON 4xx replies (spaced past 2s cooldown) drop the session on the 3rd reply
    {
      let nowMs = Date.parse('2026-12-22T12:00:00.000Z');
      let tk = 0;
      let bootCalls = 0;
      const fetchMock = vi.fn<ZarzFetch>(async (url) => {
        if (url.endsWith('/tickets')) return jsonResponse({ ticket_id: `tk_r3a_${++tk}` });
        if (url.endsWith('/dl/tid')) return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
        if (url.includes('/bootstrap?')) {
          bootCalls++;
          return jsonResponse({ error: 'not found' }, 404);
        }
        return jsonResponse({}, 404);
      });
      const session = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, new BrokerThrottle({ nowMs: () => nowMs }));
      const lostSpy = vi.fn();
      session.onLost(lostSpy);
      const tidal = new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

      // Attempt 1 -> transient, keeps session
      await expect(tidal.stream('1')).rejects.toBeInstanceOf(ZarzError);
      expect(session.verified).toBe(true);
      expect(bootCalls).toBe(1);

      // Call inside 2s cooldown must NOT prevent reaching 3 later
      nowMs += 500;
      await expect(tidal.stream('1')).rejects.toBeInstanceOf(ZarzError);
      expect(bootCalls).toBe(1);

      // Attempt 2 (past 2s cooldown) -> still transient, keeps session
      nowMs += 2_000;
      await expect(tidal.stream('1')).rejects.toBeInstanceOf(ZarzError);
      expect(session.verified).toBe(true);
      expect(bootCalls).toBe(2);

      // Attempt 3 (past 2s cooldown) -> 3rd consecutive JSON 4xx -> drops session & requests verification!
      nowMs += 2_500;
      await expect(tidal.stream('1')).rejects.toBeInstanceOf(VerificationRequiredError);
      expect(bootCalls).toBe(3);
      expect(session.verified).toBe(false);
      expect(session.expired).toBe(true);
      expect(lostSpy).toHaveBeenCalledTimes(1);
    }

    // 2) Empty/malformed 2xx also reaches verification on 3rd strike, AND any success resets the count
    {
      let nowMs = Date.parse('2026-12-22T12:10:00.000Z');
      let tk = 0;
      let dlShouldSucceed = false;
      let bootMode: 'empty200' | 'malformed200' = 'empty200';
      const fetchMock = vi.fn<ZarzFetch>(async (url) => {
        if (url.endsWith('/tickets')) return jsonResponse({ ticket_id: `tk_r3b_${++tk}` });
        if (url.endsWith('/dl/tid')) {
          if (dlShouldSucceed) return makeDownloadSuccess('tidal');
          return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
        }
        if (url.includes('/bootstrap?')) {
          if (bootMode === 'empty200') return jsonResponse({}, 200);
          return new Response('{broken-json', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return jsonResponse({}, 404);
      });
      const session = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, new BrokerThrottle({ nowMs: () => nowMs }));
      const tidal = new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

      // 2 strikes (empty 200 + malformed 200) -> still verified
      await expect(tidal.stream('2')).rejects.toBeInstanceOf(ZarzError);
      nowMs += 2_500;
      bootMode = 'malformed200';
      await expect(tidal.stream('2')).rejects.toBeInstanceOf(ZarzError);
      expect(session.verified).toBe(true);

      // A successful call resets the counter back to 0!
      dlShouldSucceed = true;
      expect((await tidal.stream('2'))?.url).toContain('.flac');
      dlShouldSucceed = false;

      // Needs 3 fresh strikes again before dropping
      nowMs += 2_500;
      await expect(tidal.stream('2')).rejects.toBeInstanceOf(ZarzError);
      nowMs += 2_500;
      await expect(tidal.stream('2')).rejects.toBeInstanceOf(ZarzError);
      expect(session.verified).toBe(true);
      nowMs += 2_500;
      await expect(tidal.stream('2')).rejects.toBeInstanceOf(VerificationRequiredError);
      expect(session.verified).toBe(false);
    }

    // 3) HTML (200 & 403), 3xx, 429, 5xx, and network errors NEVER count toward the 3-strike threshold
    {
      let nowMs = Date.parse('2026-12-22T12:20:00.000Z');
      let tk = 0;
      const nonCountingReplies: Array<() => Response | never> = [
        () => new Response('<html><body>Cloudflare</body></html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
        () => new Response('<!DOCTYPE html><html><body>Captive</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
        () => new Response('', { status: 302, headers: { Location: 'http://portal.local' } }),
        () => jsonResponse({ code: 'INTERNAL_ERROR' }, 503),
        () => {
          throw new TypeError('network down');
        },
        () => jsonResponse({ code: 'RATE_LIMITED', retry_after_seconds: 1 }, 429),
      ];
      let idx = 0;
      const throttle = new BrokerThrottle({
        nowMs: () => nowMs,
        sleepMs: async (ms) => {
          nowMs += ms;
        },
      });
      const fetchMock = vi.fn<ZarzFetch>(async (url) => {
        if (url.endsWith('/tickets')) return jsonResponse({ ticket_id: `tk_r3c_${++tk}` });
        if (url.endsWith('/dl/tid')) return jsonResponse({ origin: 'gateway', code: 'VERIFY_REQUIRED' }, 428);
        if (url.includes('/bootstrap?')) {
          return nonCountingReplies[idx++ % nonCountingReplies.length]!();
        }
        return jsonResponse({}, 404);
      });
      const session = verifiedSession('tidal-web@1.2.5', fetchMock, () => nowMs, throttle);
      const tidal = new TidalProvider({ session, fetchImpl: fetchMock, now: () => nowMs });

      for (let i = 0; i < nonCountingReplies.length; i++) {
        await expect(tidal.stream('3')).rejects.toThrow();
        expect(session.verified).toBe(true);
        expect(session.expired).toBe(false);
        nowMs += 3_000;
      }
    }
  });

  it('makes zero broker, Tidal catalogue, or Qobuz web-search fallback calls while a provider is refused (Rule 3)', async () => {
    const nowMs = Date.parse('2026-12-23T02:30:00.000Z');
    const seenUrls: string[] = [];
    const qobuzFetch = vi.fn<ZarzFetch>(async (url) => {
      seenUrls.push(url);
      if (url.endsWith('/tickets') || url.endsWith('/session/refresh')) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }
      return jsonResponse({ tracks: { items: [] } }, 200);
    });
    const qSession = verifiedSession('qobuz-web@1.2.21', qobuzFetch, () => nowMs);
    const qobuz = new QobuzProvider({ session: qSession, fetchImpl: qobuzFetch, now: () => nowMs });

    // Trigger 2 consecutive opaque 403s on /tickets -> refused
    await expect(qobuz.stream('101')).rejects.toThrow();
    await expect(qobuz.stream('102')).rejects.toThrow();
    expect(qSession.isRefused()).toBe(true);

    const countAtRefusal = seenUrls.length;
    expect(await qobuz.search('Dramaturgy')).toEqual([]);
    expect(await qobuz.stream('103')).toBeNull();
    expect(seenUrls.length).toBe(countAtRefusal);
    expect(seenUrls.some((u) => u.includes('www.qobuz.com'))).toBe(false);

    // Tidal refused -> zero OAuth/catalogue/broker calls
    const tidalUrls: string[] = [];
    const tidalFetch = vi.fn<ZarzFetch>(async (url) => {
      tidalUrls.push(url);
      return jsonResponse({ error: 'Forbidden' }, 403);
    });
    const tSession = verifiedSession('tidal-web@1.2.5', tidalFetch, () => nowMs);
    const tidal = new TidalProvider({ session: tSession, fetchImpl: tidalFetch, now: () => nowMs });
    await expect(tidal.stream('201')).rejects.toThrow();
    await expect(tidal.stream('202')).rejects.toThrow();
    expect(tSession.isRefused()).toBe(true);
    const tCount = tidalUrls.length;
    expect(await tidal.search('Dramaturgy')).toEqual([]);
    expect(await tidal.stream('203')).toBeNull();
    expect(tidalUrls.length).toBe(tCount);
  });
});
