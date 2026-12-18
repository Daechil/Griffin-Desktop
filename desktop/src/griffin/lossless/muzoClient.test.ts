import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLAC_HEADER_BYTES, MUZO_ENDPOINT } from '@bitchord/shared/griffin/muzo';
import { LosslessConfigStore, type SafeStorageLike } from './losslessStore';
import { MuzoClient } from './muzoClient';

function buildFlacHeader(durationSec: number, sampleRateHz = 44100, bitDepth = 16, channels = 2): Uint8Array {
  const totalSamples = BigInt(sampleRateHz) * BigInt(durationSec);
  const buf = new Uint8Array(FLAC_HEADER_BYTES);
  buf[0] = 0x66;
  buf[1] = 0x4c;
  buf[2] = 0x61;
  buf[3] = 0x43;
  buf[4] = 0x00;
  buf[5] = 0x00;
  buf[6] = 0x00;
  buf[7] = 34;

  const ch = (channels - 1) & 0x07;
  const bps = (bitDepth - 1) & 0x1f;
  const hi = Number((totalSamples >> 32n) & 0x0fn);
  const lo = Number(totalSamples & 0xffffffffn);

  buf[18] = (sampleRateHz >>> 12) & 0xff;
  buf[19] = (sampleRateHz >>> 4) & 0xff;
  buf[20] = ((sampleRateHz & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = ((bps & 0x0f) << 4) | hi;
  buf[22] = (lo >>> 24) & 0xff;
  buf[23] = (lo >>> 16) & 0xff;
  buf[24] = (lo >>> 8) & 0xff;
  buf[25] = lo & 0xff;
  return buf;
}

describe('Muzo encrypted store & MuzoClient security boundaries', () => {
  let tmpDir: string;
  let storeFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'griffin-muzo-test-'));
    storeFile = join(tmpDir, 'griffin-lossless.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeCrypto(opts: { available?: boolean; throwEncrypt?: boolean; throwDecrypt?: boolean } = {}): SafeStorageLike {
    return {
      isEncryptionAvailable: () => opts.available ?? true,
      encryptString: (plain) => {
        if (opts.throwEncrypt) throw new Error('DPAPI_ENCRYPT_ERR');
        return Buffer.from(`SEALED:${plain}`, 'utf8');
      },
      decryptString: (buf) => {
        if (opts.throwDecrypt) throw new Error('DPAPI_DECRYPT_ERR');
        const text = buf.toString('utf8');
        if (!text.startsWith('SEALED:')) throw new Error('BAD_CIPHERTEXT');
        return text.slice('SEALED:'.length);
      },
    };
  }

  it('enforces safeStorage fail-closed, non-clobber on keychain failures, and zero raw key exposure in status', () => {
    const SECRET_1 = 'mz_personal_secret_KEY_ONE_9876';
    const SECRET_2 = 'mz_personal_secret_KEY_TWO_5432';

    // 1. Fail-closed when safeStorage is unavailable: no plaintext written
    const unavailableStore = new LosslessConfigStore({
      filePath: storeFile,
      crypto: makeCrypto({ available: false }),
    });
    const failedSave = unavailableStore.saveMuzoKey('muzo-1', SECRET_1);
    expect(failedSave.ok).toBe(false);
    expect(failedSave.error).toBe('storage_unavailable');
    expect(failedSave.status.hasKey).toBe(false);
    expect(JSON.stringify(failedSave)).not.toContain(SECRET_1);

    // 2. Successful encrypted save: disk file never holds plaintext; status never exposes raw key
    const okStore = new LosslessConfigStore({
      filePath: storeFile,
      crypto: makeCrypto({ available: true }),
    });
    const saved = okStore.saveMuzoKey('muzo-1', SECRET_1);
    expect(saved.ok).toBe(true);
    expect(saved.status.hasKey).toBe(true);
    expect(saved.status.maskedHint).toBe('••••9876');
    expect(JSON.stringify(saved)).not.toContain(SECRET_1);

    const rawOnDisk = readFileSync(storeFile, 'utf8');
    expect(rawOnDisk).not.toContain(SECRET_1);
    expect(rawOnDisk).toContain('"sealed": true');

    // 3. Non-clobber on temporary decryption failure: read returns null, disk blob stays intact
    const transientDecryptFailStore = new LosslessConfigStore({
      filePath: storeFile,
      crypto: makeCrypto({ available: true, throwDecrypt: true }),
    });
    expect(transientDecryptFailStore.hasMuzoKey('muzo-1')).toBe(true);
    expect(transientDecryptFailStore.readMuzoKey('muzo-1')).toBeNull();
    expect(transientDecryptFailStore.getMuzoKeyStatus('muzo-1').hasKey).toBe(true);
    expect(transientDecryptFailStore.getMuzoKeyStatus('muzo-1').maskedHint).toBeNull();

    // 4. Non-clobber on encryption failure when attempting to replace existing key
    const encryptFailStore = new LosslessConfigStore({
      filePath: storeFile,
      crypto: makeCrypto({ available: true, throwEncrypt: true }),
    });
    const replaceFail = encryptFailStore.saveMuzoKey('muzo-1', SECRET_2);
    expect(replaceFail.ok).toBe(false);
    expect(replaceFail.error).toBe('encrypt_failed');
    expect(replaceFail.status.hasKey).toBe(true);

    // Reloading with healthy keychain still decrypts the original SECRET_1 intact!
    const recoveredStore = new LosslessConfigStore({
      filePath: storeFile,
      crypto: makeCrypto({ available: true }),
    });
    expect(recoveredStore.readMuzoKey('muzo-1')).toBe(SECRET_1);
  });

  it('probes /api/v1/user/me without burning stream quota, enforces redirect:manual, and masks serverSaid secrets', async () => {
    const SECRET = 'mz_live_probe_secret_4242';
    const store = new LosslessConfigStore({ filePath: storeFile, crypto: makeCrypto() });
    store.saveMuzoKey('muzo-1', SECRET);

    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ user: 'ok' }), { status: 200 });
      }
      if (calls.length === 2) {
        return new Response(
          JSON.stringify({ error: `Rejected key ${SECRET} with Bearer leaked_tok\r\nline2` }),
          { status: 401 },
        );
      }
      // 3rd call: redirect MUST be rejected (never followed)
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
    });

    const client = new MuzoClient({ store, fetchImpl: fetchMock, userAgent: () => 'Griffin/test' });

    const okRes = await client.testKey('muzo-1');
    expect(okRes.ok).toBe(true);
    expect(calls[0]!.url).toBe('https://data.kouzu.in/api/v1/user/me');
    expect(calls[0]!.init.redirect).toBe('manual');
    const hdrs = calls[0]!.init.headers as Record<string, string>;
    expect(hdrs['X-API-Key']).toBe(SECRET);
    expect(hdrs.Authorization).toBe(`Bearer ${SECRET}`);

    const refusedRes = await client.testKey('muzo-1');
    expect(refusedRes.ok).toBe(false);
    expect(refusedRes.kind).toBe('rejected');
    expect(refusedRes.statusCode).toBe(401);
    expect(refusedRes.reason).not.toContain(SECRET);
    expect(refusedRes.reason).not.toContain('leaked_tok');
    expect(refusedRes.reason).toContain('***');
    expect(refusedRes.reason).not.toMatch(/[\r\n]/);

    const redirectRes = await client.testKey('muzo-1');
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.errorCode).toBe('redirect_blocked');
    expect(redirectRes.statusCode).toBe(302);
  });

  it('resolves by videoId with 42-byte FLAC STREAMINFO check, HTTPS-only CDN mirror failover, and duration verification', async () => {
    const SECRET = 'mz_live_stream_secret_7777';
    const store = new LosslessConfigStore({ filePath: storeFile, crypto: makeCrypto() });
    store.saveMuzoKey('muzo-1', SECRET);

    const seen: Array<{ url: string; init: RequestInit }> = [];
    const validFlac240 = buildFlacHeader(240, 96000, 24, 2);

    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if (url === `${MUZO_ENDPOINT}?id=abc123XYZ`) {
        return new Response(
          JSON.stringify({
            url: 'http://insecure-cdn.example/track.flac', // MUST be rejected (non-HTTPS)
            urls: [
              'https://cdn1.example/redirect.flac', // 302 redirect -> MUST fail probe
              'https://cdn2.example/not-flac.bin', // garbage bytes -> MUST fail probe
              'https://cdn3.example/good.flac', // valid 42-byte FLAC STREAMINFO
              'https://cdn4.example/backup.flac', // remaining backup mirror
            ],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://cdn1.example/redirect.flac') {
        return new Response(null, { status: 302, headers: { Location: 'https://other.example/x.flac' } });
      }
      if (url === 'https://cdn2.example/not-flac.bin') {
        return new Response(new Uint8Array(64).fill(0x41), { status: 206 });
      }
      if (url === 'https://cdn3.example/good.flac') {
        return new Response(Buffer.from(validFlac240), {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-41/48000000' },
        });
      }
      return new Response(null, { status: 404 });
    });

    const client = new MuzoClient({ store, fetchImpl: fetchMock, userAgent: () => 'Griffin/test' });
    const res = await client.resolveStream('muzo-1', 'abc123XYZ', { expectedDurationSec: 238, lengthSlackSec: 5 });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.stream.url).toBe('https://cdn3.example/good.flac');
      expect(res.stream.mirrors).toEqual(['https://cdn4.example/backup.flac']);
      expect(res.stream.durationSec).toBe(240);
      expect(res.stream.format).toEqual({
        codec: 'flac',
        bitDepth: 24,
        sampleRateHz: 96000,
        kbps: 1600,
      });
    }

    // Verify insecure HTTP CDN was NEVER probed and CDN probes NEVER received API keys
    expect(seen.some((c) => c.url.startsWith('http://'))).toBe(false);
    const cdnCalls = seen.filter((c) => c.url.startsWith('https://cdn'));
    expect(cdnCalls.length).toBe(3);
    for (const c of cdnCalls) {
      expect(c.init.redirect).toBe('manual');
      const h = c.init.headers as Record<string, string>;
      expect(h.Range).toBe('bytes=0-41');
      expect(h['X-API-Key']).toBeUndefined();
      expect(h.Authorization).toBeUndefined();
    }

    // Duration mismatch (240s vs expected 180s) MUST be rejected cleanly
    const mismatch = await client.resolveStream('muzo-1', 'abc123XYZ', { expectedDurationSec: 180, lengthSlackSec: 5 });
    expect(mismatch).toEqual({
      ok: false,
      kind: 'duration_mismatch',
      actualDurationSec: 240,
      expectedDurationSec: 180,
    });
  });

  it('sets HTTP 429 cooldown from Retry-After or 00:00 UTC and short-circuits subsequent calls immediately', async () => {
    const SECRET = 'mz_live_429_secret_9999';
    const store = new LosslessConfigStore({ filePath: storeFile, crypto: makeCrypto() });
    store.saveMuzoKey('muzo-1', SECRET);

    let now = Date.UTC(2026, 11, 18, 22, 0, 0);
    const fetchMock = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '60' } }));
    const client = new MuzoClient({
      store,
      fetchImpl: fetchMock,
      userAgent: () => 'Griffin/test',
      nowMs: () => now,
    });

    const first = await client.resolveStream('muzo-1', 'vid1');
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.kind).toBe('rate_limited');
      expect(first.cooldownUntilMs).toBe(now + 60_000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call during cooldown short-circuits without hitting the network!
    now += 10_000;
    const second = await client.resolveStream('muzo-1', 'vid2');
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.kind).toBe('rate_limited');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After cooldown expires, 429 without Retry-After cools down until next 00:00 UTC
    now += 60_000;
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429 }));
    const third = await client.resolveStream('muzo-1', 'vid3');
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.kind).toBe('rate_limited');
      expect(third.cooldownUntilMs).toBe(Date.UTC(2026, 11, 19, 0, 0, 0));
    }
  });
});
