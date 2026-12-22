// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assembleFlacFromCmaf, fetchManifestAudio, MAX_MANIFEST_BYTES, parseDashSegments, readResponseBytes } from './manifestFile';
import { MAX_AUTOMIX_AUDIO_BYTES } from './automix/fetchAudio';

function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const payloadLen = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(8 + payloadLen);
  out.set(u32be(out.byteLength), 0);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, payload);
}

function makeCmafInit(): Uint8Array {
  const tkhdPayload = new Uint8Array(80);
  new DataView(tkhdPayload.buffer).setUint32(8, 1, false);
  const tkhd = fullBox('tkhd', 0, 1, tkhdPayload);

  const mdhdPayload = new Uint8Array(20);
  new DataView(mdhdPayload.buffer).setUint32(8, 44100, false);
  const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);

  const streamInfo = new Uint8Array(34);
  streamInfo[10] = (44100 >> 12) & 0xff;
  streamInfo[11] = (44100 >> 4) & 0xff;
  streamInfo[12] = ((44100 & 0x0f) << 4) | (1 << 1);
  streamInfo[13] = 0xf0;
  const dflaPayload = new Uint8Array(4 + 34);
  dflaPayload[0] = 0x80;
  dflaPayload[3] = 34;
  dflaPayload.set(streamInfo, 4);
  const dfla = fullBox('dfLa', 0, 0, dflaPayload);

  const fLaC = box('fLaC', new Uint8Array(28), dfla);
  const stsd = box('stsd', new Uint8Array(8), fLaC);
  const stbl = box('stbl', stsd);
  const minf = box('minf', stbl);
  const mdia = box('mdia', mdhd, minf);
  const trak = box('trak', tkhd, mdia);
  const mvex = box('mvex', fullBox('trex', 0, 0, new Uint8Array(20)));
  return box('moov', trak, mvex);
}

function makeFragment(sampleSizes: number[], sampleDuration: number, startTag: number): Uint8Array {
  const tfhd = fullBox('tfhd', 0, 0, u32be(1));
  const trunPayload = new Uint8Array(8 + sampleSizes.length * 8);
  const tv = new DataView(trunPayload.buffer);
  tv.setUint32(0, sampleSizes.length, false);
  // Placeholder dataOffset overwritten once moof size is known.
  const totalData = sampleSizes.reduce((s, n) => s + n, 0);
  const frames = new Uint8Array(totalData);
  let fAt = 0;
  for (let i = 0; i < sampleSizes.length; i++) {
    tv.setUint32(8 + i * 8, sampleDuration, false);
    tv.setUint32(8 + i * 8 + 4, sampleSizes[i]!, false);
    frames[fAt] = 0xff;
    frames[fAt + 1] = (startTag + i) & 0xff;
    fAt += sampleSizes[i]!;
  }
  const trun = fullBox('trun', 0, 0x000301, trunPayload);
  const traf = box('traf', tfhd, trun);
  const moof = box('moof', traf);
  // dataOffset relative to moof start = moof.byteLength + 8 (mdat header).
  new DataView(moof.buffer, moof.byteLength - trun.byteLength + 16, 4).setInt32(0, moof.byteLength + 8, false);
  const mdat = box('mdat', frames);
  const seg = new Uint8Array(moof.byteLength + mdat.byteLength);
  seg.set(moof, 0);
  seg.set(mdat, moof.byteLength);
  return seg;
}

describe('assembleFlacFromCmaf', () => {
  it('writes a sorted SEEKTABLE pointing to exact frame byte offsets across VBR fragments', () => {
    const init = makeCmafInit();
    // 30 frames * 4096 samples = ~2.79s at 44100 Hz, varying sizes.
    const sizes = Array.from({ length: 30 }, (_, i) => (i < 15 ? 48 : 320));
    const seg1 = makeFragment(sizes.slice(0, 15), 4096, 0);
    const seg2 = makeFragment(sizes.slice(15), 4096, 15);

    const flac = assembleFlacFromCmaf(init, [seg1, seg2]);
    expect(String.fromCharCode(...flac.subarray(0, 4))).toBe('fLaC');

    // Block 0: STREAMINFO (not last), Block 1: SEEKTABLE (last).
    expect(flac[4]! & 0x80).toBe(0);
    expect(flac[4]! & 0x7f).toBe(0);
    const siLen = (flac[5]! << 16) | (flac[6]! << 8) | flac[7]!;
    expect(siLen).toBe(34);

    const stHdrAt = 8 + siLen;
    expect(flac[stHdrAt]! & 0x80).toBe(0x80);
    expect(flac[stHdrAt]! & 0x7f).toBe(3);
    const stLen = (flac[stHdrAt + 1]! << 16) | (flac[stHdrAt + 2]! << 8) | flac[stHdrAt + 3]!;
    expect(stLen % 18).toBe(0);
    expect(stLen / 18).toBeGreaterThanOrEqual(5);

    const audioStart = stHdrAt + 4 + stLen;
    const view = new DataView(flac.buffer, flac.byteOffset);
    let prevSample = -1;
    for (let p = stHdrAt + 4; p < audioStart; p += 18) {
      const sampleNum = view.getUint32(p, false) * 0x1_0000_0000 + view.getUint32(p + 4, false);
      const offset = view.getUint32(p + 8, false) * 0x1_0000_0000 + view.getUint32(p + 12, false);
      const samples = view.getUint16(p + 16, false);
      expect(sampleNum).toBeGreaterThan(prevSample);
      expect(samples).toBe(4096);
      const frameIdx = Math.round(sampleNum / 4096);
      expect(flac[audioStart + offset]).toBe(0xff);
      expect(flac[audioStart + offset + 1]).toBe(frameIdx & 0xff);
      prevSample = sampleNum;
    }
  });
});

// GRIFFIN: P1-11 regression tests for DASH negative `r` repeat resolution & segment count upper bounds.
describe('parseDashSegments (P1-11 negative r & bounds)', () => {
  it('computes negative r repeat count from next S@t and from Period/MPD duration', () => {
    const mpdWithNextT = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT14S">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="44100" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="176400" r="-1"/>
                  <S t="529200" d="88200"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const plan1 = parseDashSegments(mpdWithNextT, null);
    expect('media' in plan1).toBe(true);
    if ('media' in plan1) {
      expect(plan1.media).toEqual([
        'https://cdn.example/seg_1.m4s',
        'https://cdn.example/seg_2.m4s',
        'https://cdn.example/seg_3.m4s',
        'https://cdn.example/seg_4.m4s',
      ]);
    }

    const mpdWithPeriodDuration = `<?xml version="1.0"?>
      <MPD>
        <Period duration="PT12S">
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="44100" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="176400" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const plan2 = parseDashSegments(mpdWithPeriodDuration, null);
    expect('media' in plan2).toBe(true);
    if ('media' in plan2) {
      expect(plan2.media).toHaveLength(3);
    }
  });

  it('rejects uncomputable negative r and oversized repeat counts before assembling', () => {
    const uncomputable = `<?xml version="1.0"?>
      <MPD>
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="44100" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="176400" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    expect(() => parseDashSegments(uncomputable, null)).toThrow(/duration/i);

    const oversized = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT3M">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="44100" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="176400" r="100000"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    expect(() => parseDashSegments(oversized, null)).toThrow(/safety limit/i);

    const oversizedDurationTemplate = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT100H">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="1" duration="1" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1"/>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    expect(() => parseDashSegments(oversizedDurationTemplate, null)).toThrow(/safety limit/i);
  });

  it('follows DASH-IF timing model (presentationTimeOffset + periodDuration * timescale) and rejects multi-period unknown end (A5)', () => {
    // Exact DASH-IF case: timescale=1, presentationTimeOffset=1, duration=10s, first t=0, d=2, r=-1 -> endTick=11 -> 6 segments (0,2,4,6,8,10)
    const ptoMpd = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT10S">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="1" presentationTimeOffset="1" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Time$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="2" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const plan = parseDashSegments(ptoMpd, null);
    expect('media' in plan).toBe(true);
    if ('media' in plan) {
      expect(plan.media).toEqual([
        'https://cdn.example/seg_0.m4s',
        'https://cdn.example/seg_2.m4s',
        'https://cdn.example/seg_4.m4s',
        'https://cdn.example/seg_6.m4s',
        'https://cdn.example/seg_8.m4s',
        'https://cdn.example/seg_10.m4s',
      ]);
    }

    // Multi-period MPD with unknown Period end must be rejected
    const multiPeriodUnknown = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT20S">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="1" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="2" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
        <Period>
          <AdaptationSet>
            <Representation id="2" bandwidth="512000">
              <SegmentTemplate timescale="1" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="2" r="0"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    expect(() => parseDashSegments(multiPeriodUnknown, null)).toThrow(/multi-period/i);

    // P1-6 / A5: Multi-period MPD MUST be rejected even when both Periods have explicit known durations
    const multiPeriodKnownDurations = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT20S">
        <Period duration="PT10S">
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="1" initialization="https://cdn.example/init1.mp4" media="https://cdn.example/p1_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="2" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
        <Period duration="PT10S">
          <AdaptationSet>
            <Representation id="2" bandwidth="512000">
              <SegmentTemplate timescale="1" initialization="https://cdn.example/init2.mp4" media="https://cdn.example/p2_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="2" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    expect(() => parseDashSegments(multiPeriodKnownDurations, null)).toThrow(/multi-period/i);

    // P1-6 / A5: Single-period fractional r=-1 retains floating-point precision until final Math.ceil
    // 10.4s at timescale=1, t=0, d=2 -> ceil(10.4 / 2) = 6 segments (NOT 5!)
    const fractionalDurationMpd = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT10.4S">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="1" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="2" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const fractionalPlan = parseDashSegments(fractionalDurationMpd, null);
    expect('media' in fractionalPlan).toBe(true);
    if ('media' in fractionalPlan) {
      expect(fractionalPlan.media).toHaveLength(6);
      expect(fractionalPlan.media[5]).toBe('https://cdn.example/seg_6.m4s');
    }

    // P2-2: exact rational boundary avoids IEEE-754 overshoot:
    // PT4.4S at timescale=100, t=0, d=110, r=-1 -> 4.4 * 100 / 110 = 4 exact (NOT 4.000000000000001 -> 5!)
    const exactBoundaryMpd = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT4.4S">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="100" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="110" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const exactBoundaryPlan = parseDashSegments(exactBoundaryMpd, null);
    expect('media' in exactBoundaryPlan).toBe(true);
    if ('media' in exactBoundaryPlan) {
      expect(exactBoundaryPlan.media).toHaveLength(4);
      expect(exactBoundaryPlan.media[3]).toBe('https://cdn.example/seg_4.m4s');
    }

    // P2-2: duration-based SegmentTemplate without SegmentTimeline also uses exact rational math
    const exactDurationTemplateMpd = `<?xml version="1.0"?>
      <MPD mediaPresentationDuration="PT4.4S">
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="100" duration="110" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1"/>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const exactDurPlan = parseDashSegments(exactDurationTemplateMpd, null);
    expect('media' in exactDurPlan).toBe(true);
    if ('media' in exactDurPlan) {
      expect(exactDurPlan.media).toHaveLength(4);
    }
  });
});

// GRIFFIN: upstream BitChord-PC 356b02df — streaming size cap regression tests.
describe('streaming download size caps (8 MB manifest & 160 MB Automix audio)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeChunkedStream(chunkSize: number, totalChunks: number) {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalChunks) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(new Uint8Array(chunkSize).fill(pulled & 0xff));
      },
      cancel() {
        cancelled = true;
      },
    });
    return {
      stream,
      get pulled() {
        return pulled;
      },
      get cancelled() {
        return cancelled;
      },
    };
  }

  it('rejects oversized manifests (>8 MB) while streaming and cancels the stream early', async () => {
    expect(MAX_MANIFEST_BYTES).toBe(8 * 1024 * 1024);
    // 20 chunks of 1 MiB = 20 MiB total; must cancel right after crossing 8 MiB.
    const src = makeChunkedStream(1024 * 1024, 20);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(src.stream, { status: 200 })),
    );

    await expect(
      fetchManifestAudio('https://cdn.example/huge.mpd', 'dash', 'flac', () => {}),
    ).rejects.toThrow(/over 8388608 bytes/i);
    expect(src.cancelled).toBe(true);
    expect(src.pulled).toBeLessThan(12);
  });

  it('caps direct-URL manifest audio while streaming and cancels remaining chunks', async () => {
    const mpd = `<?xml version="1.0"?>
      <MPD>
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <BaseURL>https://cdn.example/track.flac</BaseURL>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const audioSrc = makeChunkedStream(512, 20); // 10 KiB total
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.includes('manifest.mpd')) return new Response(mpd, { status: 200 });
        return new Response(audioSrc.stream, { status: 200 });
      }),
    );

    const assembled = await fetchManifestAudio(
      'https://cdn.example/manifest.mpd',
      'dash',
      'flac',
      () => {},
      undefined,
      1024,
    );
    expect(assembled.bytes.byteLength).toBe(1024);
    expect(audioSrc.cancelled).toBe(true);
    expect(audioSrc.pulled).toBeLessThanOrEqual(4);
  });

  it('stops fetching DASH segments once maxBytes budget is exhausted and exposes 160 MB Automix cap', async () => {
    expect(MAX_AUTOMIX_AUDIO_BYTES).toBe(160 * 1024 * 1024);
    const init = makeCmafInit();
    const segs = Array.from({ length: 12 }, (_, i) => makeFragment([64, 64, 64, 64], 4096, i * 4));
    const mpd = `<?xml version="1.0"?>
      <MPD>
        <Period>
          <AdaptationSet>
            <Representation id="1" bandwidth="1024000">
              <SegmentTemplate timescale="44100" initialization="https://cdn.example/init.mp4" media="https://cdn.example/seg_$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="0" d="16384" r="11"/>
                </SegmentTimeline>
              </SegmentTemplate>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`;

    const fetchedSegments: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.includes('segmented.mpd')) return new Response(mpd, { status: 200 });
        if (s.includes('init.mp4')) return new Response(new Uint8Array(init), { status: 200 });
        const m = /seg_(\d+)\.m4s/.exec(s);
        if (m) {
          fetchedSegments.push(m[1]!);
          return new Response(new Uint8Array(segs[Number(m[1]) - 1]!), { status: 200 });
        }
        return new Response(null, { status: 404 });
      }),
    );

    // Budget only enough for init + 1 segment -> workers must stop early instead of downloading all 12.
    const cap = init.byteLength + segs[0]!.byteLength;
    const assembled = await fetchManifestAudio(
      'https://cdn.example/segmented.mpd',
      'dash',
      'flac',
      () => {},
      undefined,
      cap,
    );
    expect(String.fromCharCode(...assembled.bytes.subarray(0, 4))).toBe('fLaC');
    expect(fetchedSegments.length).toBeLessThan(12);

    // Verify readResponseBytes truncates streaming audio at cap and cancels upstream reader immediately.
    const bigSrc = makeChunkedStream(1024, 50);
    const capped = await readResponseBytes(new Response(bigSrc.stream, { status: 200 }), 2500, true);
    expect(capped.byteLength).toBe(2500);
    expect(bigSrc.cancelled).toBe(true);
    expect(bigSrc.pulled).toBeLessThanOrEqual(4);
  });
});
