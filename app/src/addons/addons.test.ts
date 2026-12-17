import { describe, expect, it, vi } from 'vitest';
import manifestFixture from '../../../fixtures/addon/manifest.json';
import searchFixture from '../../../fixtures/addon/search-let-down.json';
import streamFixture from '../../../fixtures/addon/stream-let-down.json';
import { ranked, sharesArtist, withinSeconds } from '@/data/match/trackMatcher';
import { defaultGriffinUserAgent, resolveAddonRequestHeaders } from '@bitchord/shared/griffin/addonUserAgent';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { AddonClient, endpoint, manifestUrl, normalizeBase, redact } from './client';
import { formatOf, isBetter, isLossless, qualityTier, summary, unplayable } from './format';
import { mimeTypeFor } from './media';
import { asFlag, parseManifest, parseSearch, parseStream, qualityOptions, sanitizeUserAgent } from './models';
import { parseTrackKey, trackKey } from './resolve';
import { clientFor, type AddonConfig } from './store';

const TOKEN = 'eyJ2Ijo3.abc-DEF_123';

describe('addon URLs', () => {
  it('drops a pasted manifest.json and keeps the query, which configures the addon', () => {
    const base = normalizeBase(`https://addon.example/${TOKEN}/quality/manifest.json?sources=tidal`);
    expect(base).toBe(`https://addon.example/${TOKEN}/quality?sources=tidal`);
    expect(manifestUrl(base)).toBe(`https://addon.example/${TOKEN}/quality/manifest.json?sources=tidal`);
  });

  it('accepts the root, with or without a trailing slash', () => {
    expect(normalizeBase('https://addon.example/abc/')).toBe('https://addon.example/abc');
    expect(normalizeBase(' https://addon.example ')).toBe('https://addon.example');
    expect(normalizeBase('https://addon.example/x/addon.json')).toBe('https://addon.example/x');
  });

  it('puts an id in one path segment, so a / or ? in it cannot change the endpoint', () => {
    const url = endpoint('https://addon.example/t?sources=tidal', ['stream', 'tidal:1/../x?y'], { quality: 'LOSSLESS' });
    expect(url).toBe('https://addon.example/t/stream/tidal%3A1%2F..%2Fx%3Fy?sources=tidal&quality=LOSSLESS');
  });

  it('hides path and query (they hold the token) in logs', () => {
    expect(redact(`https://addon.example/${TOKEN}/quality?sources=tidal`)).toBe('https://addon.example/***');
  });
});

describe('addon answers (captured from a live addon)', () => {
  it('reads the manifest: settings defaults and no auth flag', () => {
    const manifest = parseManifest(manifestFixture);
    expect(manifest.id).toBe('com.unified.music.quality');
    expect(manifest.resources).toContain('search');
    expect(manifest.requiresBitChordAuth).toBe(false);
    expect(manifest.settings.find((s) => s.key === 'atmos_codec')?.defaultValue).toBe('off');
    // Its only select is Atmos, not quality: nothing to pick.
    expect(qualityOptions(manifest)).toEqual([]);
  });

  it('reads search rows', () => {
    const rows = parseSearch(searchFixture);
    expect(rows[0]).toMatchObject({ id: 'tidal:58990515', title: 'Let Down', artist: 'Radiohead', durationSec: 299, isDolbyAtmos: false });
    expect(qualityTier(`${rows[0]!.audioQuality} ${rows[0]!.format}`)).toBe('LOSSLESS');
  });

  it('matches the recording among the rows: same title, artist and runtime', () => {
    const target = { title: 'Let Down', artist: 'Radiohead', durationSec: 299, album: 'OK Computer' };
    const rows = parseSearch(searchFixture).map((r) => ({ title: r.title, artist: r.artist, durationSec: r.durationSec, album: r.album, id: r.id }));
    const matches = ranked(rows, target).filter((m) => sharesArtist(target.artist, m.artist) && withinSeconds(m, target, 5));
    expect(matches.map((m) => m.id)).toEqual(['tidal:58990515']);
  });

  it('reads a Tidal DASH stream as 16-bit FLAC in a manifest', () => {
    const stream = parseStream(streamFixture);
    expect(stream.transport).toBe('dash');
    expect(stream.isEncrypted).toBe(false);
    const format = formatOf(stream, stream.url);
    expect(format).toMatchObject({ codec: 'flac', bitDepth: 16 });
    expect(isLossless(format)).toBe(true);
    expect(unplayable(format)).toBeNull();
    expect(mimeTypeFor(stream.transport, format.codec)).toBe('application/dash+xml');
    expect(summary(format)).toBe('FLAC · 16-bit');
  });
});

describe('formats', () => {
  it('reads quality from labels when the fields are missing', () => {
    const stream = parseStream({ url: 'https://cdn.example/a.flac', quality: 'Hi-Res FLAC 24-bit 96kHz' });
    expect(formatOf(stream, stream.url)).toMatchObject({ codec: 'flac', bitDepth: 24, sampleRateHz: 96000 });
  });

  it('treats a bitrate over 3000 as bits per second', () => {
    expect(parseStream({ url: 'x', bitrate: 320000 }).kbps).toBe(320);
    expect(parseStream({ url: 'x', bitrate: 1411 }).kbps).toBe(1411);
  });

  it('ranks lossless over lossy, then depth and rate', () => {
    const flac16 = { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 };
    const flac24 = { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 };
    const mp3 = { codec: 'mp3', kbps: 320, sampleRateHz: 44100, bitDepth: null };
    expect(isBetter(flac16, mp3)).toBe(true);
    expect(isBetter(mp3, flac16)).toBe(false);
    expect(isBetter(flac24, flac16)).toBe(true);
  });

  it('refuses what Chromium can’t decode', () => {
    expect(unplayable({ codec: 'eac3-joc', kbps: null, sampleRateHz: null, bitDepth: null })).not.toBeNull();
    expect(unplayable({ codec: 'alac', kbps: null, sampleRateHz: null, bitDepth: null })).not.toBeNull();
  });

  it('refuses an encrypted rendition, however the addon spells it', () => {
    expect(parseStream({ url: 'x', encrypted: 'widevine' }).isEncrypted).toBe(true);
    expect(parseStream({ url: 'x', encrypted: 'none' }).isEncrypted).toBe(false);
    expect(parseStream({ url: 'x', encrypted: false }).isEncrypted).toBe(false);
  });
});

describe('manifest switches and keys', () => {
  it('reads flags however they are written, and nothing else', () => {
    expect([asFlag(1), asFlag('true'), asFlag('1'), asFlag(true)]).toEqual([true, true, true, true]);
    expect([asFlag(0), asFlag('false'), asFlag('off')]).toEqual([false, false, false]);
    expect([asFlag(null), asFlag('maybe'), asFlag({})]).toEqual([null, null, null]);
    expect(parseManifest({ id: 'a', bitchordAuth: '1' }).requiresBitChordAuth).toBe(true);
  });

  it('round-trips an addon row key, ids with separators included', () => {
    const key = trackKey('cfg-1', 'tidal:58990515::x');
    expect(parseTrackKey(key)).toEqual({ configId: 'cfg-1', trackId: 'tidal:58990515::x' });
    expect(parseTrackKey('dQw4w9WgXcQ')).toBeNull();
  });
});

// GRIFFIN: optional per-addon custom User-Agent tests
describe('per-addon custom User-Agent', () => {
  it('trims valid User-Agent values and strips CR/LF injection & control chars', () => {
    expect(sanitizeUserAgent('  MyCustomClient/2.0  ')).toBe('MyCustomClient/2.0');
    expect(sanitizeUserAgent('')).toBeUndefined();
    expect(sanitizeUserAgent('   \t  ')).toBeUndefined();
    expect(sanitizeUserAgent(undefined)).toBeUndefined();
    expect(sanitizeUserAgent('CustomUA/1.0\r\nX-Injected: evil')).toBe('CustomUA/1.0');
    expect(sanitizeUserAgent('\r\nX-Injected: evil')).toBeUndefined();
    expect(sanitizeUserAgent('Good\u0000Agent\u007f/3.0')).toBe('GoodAgent/3.0');
  });

  it('resolves request headers with custom UA or falls back to default Griffin UA', () => {
    const fallbackUa = defaultGriffinUserAgent('3.0.0-beta.1', 'win32');
    expect(fallbackUa).toBe('Griffin/v3.0.0-beta.1 (desktop; win32)');
    expect(resolveAddonRequestHeaders(fallbackUa)['User-Agent']).toBe(fallbackUa);
    expect(resolveAddonRequestHeaders(fallbackUa, undefined, '  CustomAddonUA/1.2  ')['User-Agent']).toBe('CustomAddonUA/1.2');
    expect(resolveAddonRequestHeaders(fallbackUa, undefined, '   ')['User-Agent']).toBe(fallbackUa);
    expect(resolveAddonRequestHeaders(fallbackUa, { 'user-agent': 'Injected/1\r\nX-Bad: 1' })['User-Agent']).toBe('Injected/1');
  });

  it('passes sanitized custom User-Agent through AddonClient and omits when unset', async () => {
    const call = vi.fn().mockResolvedValue({
      status: 200,
      headers: {},
      body: JSON.stringify({ id: 'demo', name: 'Demo', resources: ['search', 'stream'] }),
      bodyEncoding: 'text',
      url: 'https://addon.example/manifest.json',
      authed: false,
    });
    queryClient.setQueryData(extensionQueryKey, { bridge: { call } });
    try {
      const withCustomUa = new AddonClient('https://addon.example', null, '  GriffinCustom/9.9\r\nX-Bad: 1 ');
      await withCustomUa.manifest();
      expect(call).toHaveBeenLastCalledWith(
        'addon.fetch',
        {
          url: 'https://addon.example/manifest.json',
          auth: false,
          userAgent: 'GriffinCustom/9.9',
          headers: { 'User-Agent': 'GriffinCustom/9.9' },
        },
        expect.any(Object),
      );

      const withDefaultUa = new AddonClient('https://addon.example', null, '   ');
      await withDefaultUa.manifest();
      expect(call).toHaveBeenLastCalledWith(
        'addon.fetch',
        { url: 'https://addon.example/manifest.json', auth: false },
        expect.any(Object),
      );
    } finally {
      queryClient.removeQueries({ queryKey: extensionQueryKey });
    }
  });

  it('recreates AddonClient in clientFor when source.userAgent changes', () => {
    const base: AddonConfig = {
      id: 'ua-cache-test',
      label: 'UA Test',
      baseUrl: 'https://ua.example',
      enabled: true,
      qualityOptions: [],
      pickedQuality: null,
      bitchordAuth: null,
      userAgent: 'AgentA/1.0',
    };
    const first = clientFor(base);
    expect(first.userAgent).toBe('AgentA/1.0');
    expect(clientFor({ ...base, userAgent: '  AgentA/1.0  ' })).toBe(first);
    const second = clientFor({ ...base, userAgent: 'AgentB/2.0' });
    expect(second).not.toBe(first);
    expect(second.userAgent).toBe('AgentB/2.0');
  });
});
