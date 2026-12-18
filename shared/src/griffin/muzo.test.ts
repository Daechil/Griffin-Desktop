import { describe, expect, it } from 'vitest';
import {
  computeQuotaResetMs,
  extractMuzoServerSaid,
  FLAC_HEADER_BYTES,
  isAllowedHttpsUrl,
  isMuzoUrl,
  maskMuzoKeyHint,
  maskMuzoSecret,
  MUZO_ENDPOINT,
  normalizeMuzoUrl,
  parseFlacStreamInfo,
  validateMuzoApiKey,
} from './muzo';

function buildFlacHeader(opts: { sampleRateHz: number; channels?: number; bitDepth?: number; durationSec: number }): Uint8Array {
  const channels = opts.channels ?? 2;
  const bitDepth = opts.bitDepth ?? 16;
  const totalSamples = BigInt(opts.sampleRateHz) * BigInt(opts.durationSec);
  const buf = new Uint8Array(FLAC_HEADER_BYTES);
  // "fLaC"
  buf[0] = 0x66;
  buf[1] = 0x4c;
  buf[2] = 0x61;
  buf[3] = 0x43;
  // Block 0: STREAMINFO (type 0), length 34 (0x000022)
  buf[4] = 0x00;
  buf[5] = 0x00;
  buf[6] = 0x00;
  buf[7] = 34;

  // STREAMINFO bytes 10..17 (offset 18..25 in file)
  const sr = opts.sampleRateHz;
  const ch = (channels - 1) & 0x07;
  const bps = (bitDepth - 1) & 0x1f;
  const hiSamples = Number((totalSamples >> 32n) & 0x0fn);
  const loSamples = Number(totalSamples & 0xffffffffn);

  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = ((bps & 0x0f) << 4) | hiSamples;
  buf[22] = (loSamples >>> 24) & 0xff;
  buf[23] = (loSamples >>> 16) & 0xff;
  buf[24] = (loSamples >>> 8) & 0xff;
  buf[25] = loSamples & 0xff;

  return buf;
}

describe('shared muzo helpers', () => {
  it('detects and normalizes all Muzo URL forms while rejecting lookalikes', () => {
    expect(isMuzoUrl('data.kouzu.in')).toBe(true);
    expect(isMuzoUrl('  DATA.KOUZU.IN/  ')).toBe(true);
    expect(isMuzoUrl('http://data.kouzu.in')).toBe(true);
    expect(isMuzoUrl('http://data.kouzu.in/api/v1/stream/lossless?foo=1')).toBe(true);
    expect(isMuzoUrl('https://data.kouzu.in/custom/subpath')).toBe(true);

    expect(normalizeMuzoUrl('data.kouzu.in')).toBe(MUZO_ENDPOINT);
    expect(normalizeMuzoUrl('http://data.kouzu.in/anything')).toBe(MUZO_ENDPOINT);
    expect(normalizeMuzoUrl('https://data.kouzu.in/api/v1/stream/lossless')).toBe(MUZO_ENDPOINT);

    // Reject lookalike hosts, credentials, and non-HTTP schemes
    expect(isMuzoUrl('')).toBe(false);
    expect(isMuzoUrl('https://evil-data.kouzu.in')).toBe(false);
    expect(isMuzoUrl('https://data.kouzu.in.evil.example')).toBe(false);
    expect(isMuzoUrl('https://data.kouzu.in@evil.example')).toBe(false);
    expect(isMuzoUrl('javascript://data.kouzu.in')).toBe(false);
    expect(normalizeMuzoUrl('https://addon.example.com')).toBeNull();
  });

  it('validates personal Muzo API keys strictly without any embedded default', () => {
    expect(validateMuzoApiKey('')).toEqual({ ok: false, error: 'empty_or_invalid' });
    expect(validateMuzoApiKey('   ')).toEqual({ ok: false, error: 'empty_or_invalid' });
    expect(validateMuzoApiKey('key with space')).toEqual({ ok: false, error: 'empty_or_invalid' });
    expect(validateMuzoApiKey('key\r\nX-Injected: 1')).toEqual({ ok: false, error: 'empty_or_invalid' });
    expect(validateMuzoApiKey('한글키')).toEqual({ ok: false, error: 'empty_or_invalid' });
    expect(validateMuzoApiKey('k'.repeat(513))).toEqual({ ok: false, error: 'too_long' });

    expect(validateMuzoApiKey('  mz_live_user_personal_key_1234  ')).toEqual({
      ok: true,
      key: 'mz_live_user_personal_key_1234',
    });

    expect(maskMuzoKeyHint('mz_live_user_personal_key_1234')).toBe('••••1234');
    expect(maskMuzoKeyHint('short')).toBe('••••');
  });

  it('enforces HTTPS-only URLs and masks secrets & control chars in serverSaid', () => {
    expect(isAllowedHttpsUrl('https://data.kouzu.in/api/v1/user/me')).toBe(true);
    expect(isAllowedHttpsUrl('http://data.kouzu.in/api/v1/user/me')).toBe(false);
    expect(isAllowedHttpsUrl('http://127.0.0.1/file.flac')).toBe(false);
    expect(isAllowedHttpsUrl('https://cdn.example/https://cdn.example/doubled')).toBe(false);
    expect(isAllowedHttpsUrl('javascript:alert(1)')).toBe(false);

    const secret = 'mz_secret_ABC987654321';
    expect(maskMuzoSecret(`Denied for ${secret} and Bearer tok_xyz\r\n\u0007extra`, secret)).toBe(
      'Denied for *** and Bearer *** extra',
    );

    const jsonBody = JSON.stringify({
      error: `Invalid key ${secret} (Bearer raw_bearer_tok)\n\u0000${'A'.repeat(200)}`,
    });
    const said = extractMuzoServerSaid(jsonBody, secret);
    expect(said.startsWith(': ')).toBe(true);
    expect(said).not.toContain(secret);
    expect(said).not.toContain('raw_bearer_tok');
    expect(said).not.toMatch(/[\r\n\u0000]/);
    expect(said.length).toBeLessThanOrEqual(122);
  });

  it('parses 42-byte FLAC STREAMINFO headers and rejects invalid or truncated payloads', () => {
    const valid44k = buildFlacHeader({ sampleRateHz: 44100, channels: 2, bitDepth: 16, durationSec: 238 });
    expect(parseFlacStreamInfo(valid44k)).toEqual({
      durationSec: 238,
      sampleRateHz: 44100,
      bitDepth: 16,
      channels: 2,
    });

    const validHiRes = buildFlacHeader({ sampleRateHz: 96000, channels: 2, bitDepth: 24, durationSec: 312 });
    expect(parseFlacStreamInfo(validHiRes)).toEqual({
      durationSec: 312,
      sampleRateHz: 96000,
      bitDepth: 24,
      channels: 2,
    });

    // Truncated
    expect(parseFlacStreamInfo(valid44k.subarray(0, 41))).toBeNull();
    // Wrong magic
    const badMagic = new Uint8Array(valid44k);
    badMagic[0] = 0x49; // 'I'
    expect(parseFlacStreamInfo(badMagic)).toBeNull();
    // Wrong block type
    const badBlock = new Uint8Array(valid44k);
    badBlock[4] = 0x04;
    expect(parseFlacStreamInfo(badBlock)).toBeNull();
  });

  it('computes HTTP 429 cooldown from numeric Retry-After, HTTP-date, or next 00:00 UTC', () => {
    const now = Date.UTC(2026, 11, 18, 15, 30, 0); // 2026-12-18T15:30:00Z
    expect(computeQuotaResetMs('120', now)).toBe(now + 120_000);

    const httpDate = 'Fri, 18 Dec 2026 18:00:00 GMT';
    expect(computeQuotaResetMs(httpDate, now)).toBe(Date.UTC(2026, 11, 18, 18, 0, 0));

    // Past date or missing header falls back to next 00:00 UTC
    const nextMidnightUtc = Date.UTC(2026, 11, 19, 0, 0, 0);
    expect(computeQuotaResetMs(null, now)).toBe(nextMidnightUtc);
    expect(computeQuotaResetMs('', now)).toBe(nextMidnightUtc);
    expect(computeQuotaResetMs('Fri, 18 Dec 2026 10:00:00 GMT', now)).toBe(nextMidnightUtc);
  });
});
