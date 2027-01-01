// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedAddonStream } from '@/addons/resolve';
import type { Track } from '@/data/music/types';
import type { LyricsResult } from '@/lyrics/repository';
import { getSessionFailedSources } from '@/griffin/lossless/losslessState';
import { writeLrc } from '@/lyrics/lrc';
import { deferred, type Deferred } from '@/testing/deferred';
import { assembleFlacFromCmaf, parseDashSegments, parseHlsSegments } from './manifestFile';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockDesktopSave = vi.fn();
const mockDesktopSaveLyrics = vi.fn();
const mockDesktopSaveAnimatedArt = vi.fn();
const mockDesktopFindAnimatedArt = vi.fn();
const mockDesktopExists = vi.fn().mockResolvedValue(true);
const mockDesktopRemove = vi.fn().mockResolvedValue(true);
const mockDesktopReveal = vi.fn();
const mockFetchTrackAudio = vi.fn();
const mockAddonStreamFor = vi.fn();
const mockStreamForKey = vi.fn();
const mockLookupLyrics = vi.fn<(...args: unknown[]) => Promise<LyricsResult | null>>();
const mockDownloadAnimatedSongArt = vi.fn();
const mockToast = vi.fn();
let mockPickedLyrics: Record<string, string> = {};

vi.mock('@/desktop', () => ({
  desktop: {
    platform: 'win32',
    downloads: {
      save: (...args: unknown[]) => mockDesktopSave(...args),
      saveLyrics: (...args: unknown[]) => mockDesktopSaveLyrics(...args),
      saveAnimatedArt: (...args: unknown[]) => mockDesktopSaveAnimatedArt(...args),
      findAnimatedArt: (...args: unknown[]) => mockDesktopFindAnimatedArt(...args),
      exists: (...args: unknown[]) => mockDesktopExists(...args),
      remove: (...args: unknown[]) => mockDesktopRemove(...args),
      reveal: (...args: unknown[]) => mockDesktopReveal(...args),
    },
  },
}));

vi.mock('@/playback/animatedArtDownload', () => ({
  downloadAnimatedSongArt: (...args: unknown[]) => mockDownloadAnimatedSongArt(...args),
}));

vi.mock('@/playback/automix/fetchAudio', () => ({
  fetchTrackAudio: (...args: unknown[]) => mockFetchTrackAudio(...args),
}));

vi.mock('@/addons/resolve', async () => {
  const actual = await vi.importActual<typeof import('@/addons/resolve')>('@/addons/resolve');
  return {
    ...actual,
    addonStreamFor: (...args: unknown[]) => mockAddonStreamFor(...args),
    streamForKey: (...args: unknown[]) => mockStreamForKey(...args),
  };
});

vi.mock('@/lyrics/repository', () => ({
  lookupLyrics: (...args: unknown[]) => mockLookupLyrics(...(args as [])),
}));

vi.mock('@/lyrics/useLyrics', () => ({
  useLyricsUi: {
    getState: () => ({ picked: mockPickedLyrics }),
  },
}));

vi.mock('@/playback/youtube/premium', () => ({
  premiumRouteActive: () => false,
}));

vi.mock('@/state/player', () => ({
  usePlayer: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({
        nowPlaying: null,
        automix: false,
      }),
    {
      getState: () => ({
        nowPlaying: null,
        playNext: vi.fn(),
        addToQueue: vi.fn(),
        startRadio: vi.fn(),
      }),
    },
  ),
  convertVersion: vi.fn(),
  revertToOriginal: vi.fn(),
  upgradeQuality: vi.fn(),
}));

vi.mock('@/state/toast', () => ({
  toast: (...args: unknown[]) => mockToast(...args),
  copyText: vi.fn().mockResolvedValue(true),
}));

const mockFetchTrackLinks = vi.fn().mockResolvedValue(null);

vi.mock('@/data/music/api', () => ({
  fetchTrackLinks: (...args: unknown[]) => mockFetchTrackLinks(...args),
}));

vi.mock('@/data/music/queries', () => ({
  useSignedIn: () => false,
  useLikeStatus: () => ({ data: undefined, isPending: false }),
  useSetLiked: () => ({ mutate: vi.fn(), isPending: false }),
  useSetDisliked: () => ({ mutate: vi.fn(), isPending: false }),
  useRemoveFromPlaylist: () => ({ mutate: vi.fn(), isPending: false }),
  useRemoveFromHistory: () => ({ mutate: vi.fn(), isPending: false }),
  usePlaylistOptions: () => ({ data: [], isPending: false, isError: false }),
  useAddToPlaylist: () => ({ mutate: vi.fn() }),
}));

import {
  cancelAlbumDownload,
  cancelDownload,
  collectionDownloadProgress,
  downloadAlbum,
  downloadTrack,
  probeAudioExtension,
  removeAlbumDownloads,
  removeDownloadedTrack,
  setDownloadSettings,
  useDownloadSettings,
  useDownloads,
} from './download';
import { setLocale } from '@/i18n';
import { TrackMenu } from '@/components/music/TrackMenu';
import DownloadsSettingsPage from '@/pages/DownloadsSettingsPage';

const track: Track = {
  videoId: 'dQw4w9WgXcQ',
  title: 'Never Gonna Give You Up',
  artists: [{ id: 'UC_RICK', name: 'Rick Astley' }],
  album: { id: 'MPREb_1', name: 'Whenever You Need Somebody' },
  durationSec: 213,
  explicit: false,
  thumbnail: null,
  index: 1,
  plays: null,
};

function makeBox(type: string, ...chunks: Uint8Array[]): Uint8Array {
  const payloadLen = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function makeSyntheticCmafFlac(): { init: Uint8Array; segment: Uint8Array } {
  const tkhdPayload = new Uint8Array(24);
  new DataView(tkhdPayload.buffer).setUint32(12, 1); // trackId = 1
  const tkhd = makeBox('tkhd', tkhdPayload);

  const mdhdPayload = new Uint8Array(24);
  new DataView(mdhdPayload.buffer).setUint32(12, 44100); // timescale = 44100
  const mdhd = makeBox('mdhd', mdhdPayload);

  const streamInfo = new Uint8Array(34);
  // rate 44100Hz packed at bits 80..99 (bytes 10..12)
  streamInfo[10] = (44100 >> 12) & 0xff;
  streamInfo[11] = (44100 >> 4) & 0xff;
  streamInfo[12] = (44100 & 0x0f) << 4;
  const dflaBlock = new Uint8Array(4 + 4 + 34); // FullBox header + metadata header + STREAMINFO
  dflaBlock[4] = 0x80; // last block, type 0
  dflaBlock[7] = 34;
  dflaBlock.set(streamInfo, 8);
  const dfla = makeBox('dfLa', dflaBlock);
  const flacEntry = makeBox('fLaC', new Uint8Array(28), dfla);
  const stsd = makeBox('stsd', new Uint8Array(8), flacEntry);
  const stbl = makeBox('stbl', stsd);
  const minf = makeBox('minf', stbl);
  const mdia = makeBox('mdia', mdhd, minf);
  const trak = makeBox('trak', tkhd, mdia);
  const moov = makeBox('moov', trak);

  // One moof+mdat fragment with one 4-byte sample of duration 4410 ticks
  const frameData = new Uint8Array([0xff, 0xf8, 0xaa, 0xbb]);
  const tfhdPayload = new Uint8Array(8);
  new DataView(tfhdPayload.buffer).setUint32(4, 1); // trackId = 1
  const tfhd = makeBox('tfhd', tfhdPayload);
  // Build moof first with placeholder trun data_offset, then patch data_offset to mdat payload
  const trunPlaceholder = new Uint8Array(4 + 4 + 4 + 8);
  const trunView = new DataView(trunPlaceholder.buffer);
  trunView.setUint32(0, 0x000301); // data-offset + duration + size
  trunView.setUint32(4, 1); // sample count = 1
  trunView.setUint32(12, 4410); // duration
  trunView.setUint32(16, 4); // size
  const trun = makeBox('trun', trunPlaceholder);
  const traf = makeBox('traf', tfhd, trun);
  const moof = makeBox('moof', traf);
  // data_offset relative to moof = moof.byteLength + 8 (mdat header)
  const trunOffsetInMoof = 8 + 8 + tfhd.byteLength + 8 + 8;
  new DataView(moof.buffer).setInt32(trunOffsetInMoof, moof.byteLength + 8);
  const mdat = makeBox('mdat', frameData);
  const segment = new Uint8Array(moof.byteLength + mdat.byteLength);
  segment.set(moof, 0);
  segment.set(mdat, moof.byteLength);
  return { init: moov, segment };
}

function mockFetchBytes(bytes: Uint8Array, contentType = 'application/octet-stream') {
  const reader = {
    done: false,
    read: vi.fn(async () => {
      if (reader.done) return { done: true, value: undefined };
      reader.done = true;
      return { done: false, value: bytes };
    }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': contentType, 'content-length': String(bytes.byteLength) }),
      body: { getReader: () => reader },
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
  useDownloads.setState({ active: {}, downloaded: {}, failed: {} });
  setDownloadSettings({ quality: 'auto', downloadLyrics: true, downloadAnimatedArt: false });
  mockPickedLyrics = {};
  mockDesktopSave.mockReset();
  mockDesktopSaveLyrics.mockReset();
  mockDesktopSaveAnimatedArt.mockReset();
  mockDesktopFindAnimatedArt.mockReset();
  mockDesktopFindAnimatedArt.mockResolvedValue(null);
  mockDesktopExists.mockReset();
  mockDesktopExists.mockResolvedValue(true);
  mockDesktopRemove.mockResolvedValue(true);
  mockDesktopReveal.mockReset();
  mockFetchTrackAudio.mockReset();
  mockAddonStreamFor.mockReset();
  mockStreamForKey.mockReset();
  mockLookupLyrics.mockReset();
  mockDownloadAnimatedSongArt.mockReset();
  mockDownloadAnimatedSongArt.mockResolvedValue(null);
  mockFetchTrackLinks.mockReset();
  mockFetchTrackLinks.mockResolvedValue(null);
  mockToast.mockClear();
  mockDesktopSave.mockImplementation(async (name: string, ext: string) => `C:\\Music\\BitChord\\songs\\${name}.${ext}`);
  mockDesktopSaveLyrics.mockImplementation(async (name: string, ext: string) => `C:\\Music\\BitChord\\lyrics\\${name}.${ext}`);
  mockDesktopSaveAnimatedArt.mockImplementation(async (name: string, ext: string) => `C:\\Music\\BitChord\\thumbnails\\${name}.${ext}`);
  useDownloads.setState({ active: {}, downloaded: {}, failed: {}, collections: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('probeAudioExtension, writeLrc & ManifestFile', () => {
  it('identifies FLAC, M4A, Opus, MP3, WAV, and WebM containers from magic bytes', () => {
    expect(probeAudioExtension(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), 'm4a')).toBe('flac');
    expect(probeAudioExtension(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), 'webm')).toBe('m4a');
    expect(probeAudioExtension(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), 'm4a')).toBe('opus');
    expect(probeAudioExtension(new Uint8Array([0x49, 0x44, 0x33, 0x04]), 'm4a')).toBe('mp3');
    expect(probeAudioExtension(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'm4a')).toBe('webm');
    expect(
      probeAudioExtension(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), 'm4a'),
    ).toBe('wav');
  });

  it('serializes timed lines into LRC format', () => {
    const text = writeLrc([
      { timeMs: 12500, text: 'Line one', words: [], alignment: 'start', background: null, sungUntilMs: null },
      { timeMs: 65000, text: 'Line two', words: [], alignment: 'start', background: null, sungUntilMs: null },
    ]);
    expect(text).toBe('[00:12.50]Line one\n[01:05.00]Line two');
  });

  it('parses DASH MPD and HLS playlists and assembles CMAF FLAC fragments into a valid FLAC file', () => {
    const mpd = `<MPD><Period><AdaptationSet><Representation id="flac" bandwidth="1411000"><SegmentTemplate initialization="init.mp4" media="seg-$Number$.mp4" startNumber="1"><SegmentTimeline><S d="4410" r="1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
    expect(parseDashSegments(mpd, 'https://cdn.example.com/audio/manifest.mpd')).toEqual({
      initialization: 'https://cdn.example.com/audio/init.mp4',
      media: ['https://cdn.example.com/audio/seg-1.mp4', 'https://cdn.example.com/audio/seg-2.mp4'],
    });

    const m3u8 = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\nseg-1.mp4\nseg-2.mp4';
    expect(parseHlsSegments(m3u8)).toEqual({ initialization: 'init.mp4', media: ['seg-1.mp4', 'seg-2.mp4'] });

    const { init, segment } = makeSyntheticCmafFlac();
    const flac = assembleFlacFromCmaf(init, [segment]);
    expect(String.fromCharCode(...flac.slice(0, 4))).toBe('fLaC');
    expect(probeAudioExtension(flac, 'm4a')).toBe('flac');
    expect(flac.slice(flac.byteLength - 4)).toEqual(new Uint8Array([0xff, 0xf8, 0xaa, 0xbb]));
  });
});

describe('downloadTrack', () => {
  it('downloads normal YouTube tracks as M4A and saves active TTML lyrics alongside it', async () => {
    mockAddonStreamFor.mockResolvedValue(null);
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    mockFetchTrackAudio.mockResolvedValue({
      bytes: mp4Bytes.buffer,
      musicVideo: false,
      mime: 'audio/mp4; codecs="mp4a.40.2"',
    });
    mockPickedLyrics = { dQw4w9WgXcQ: 'lrc-red' };
    mockLookupLyrics.mockResolvedValue({
      source: 'lrc-red',
      label: 'lrc.red',
      lines: [{ timeMs: 1000, text: 'We are no strangers to love', words: [], alignment: 'start', background: null, sungUntilMs: null }],
      ttml: '<tt><body><div><p begin="1.000">We are no strangers to love</p></div></body></tt>',
      rawFormat: 'ttml',
      wordSynced: true,
      synced: true,
    });

    await downloadTrack(track);

    expect(mockFetchTrackAudio).toHaveBeenCalledWith(
      'dQw4w9WgXcQ',
      expect.any(AbortSignal),
      expect.objectContaining({ preferM4a: true }),
    );
    expect(mockDesktopSave).toHaveBeenCalledWith('Rick Astley - Never Gonna Give You Up', 'm4a', expect.any(Uint8Array));
    expect(mockDesktopSaveLyrics).toHaveBeenCalledWith(
      'Rick Astley - Never Gonna Give You Up',
      'ttml',
      '<tt><body><div><p begin="1.000">We are no strangers to love</p></div></body></tt>',
    );
  });

  // GRIFFIN: a saved file is read before any provider is asked, so a wrong time in one would stay.
  it.each([[true, 0], [undefined, 1]])('saves no lyrics with doubtful times, picked by hand or not (doubtful: %s)', async (timingSuspect, files) => {
    mockAddonStreamFor.mockResolvedValue(null);
    mockFetchTrackAudio.mockResolvedValue({ bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]).buffer, musicVideo: false, mime: 'audio/mp4' });
    const found: LyricsResult = {
      source: 'lrc-red', label: 'lrc.red', ttml: '<tt/>', rawFormat: 'ttml', wordSynced: false, synced: true, timingSuspect,
      lines: [{ timeMs: 1000, text: 'line', words: [], alignment: 'start', background: null, sungUntilMs: null }],
    };
    mockLookupLyrics.mockResolvedValue(found);
    for (const picked of [{}, { dQw4w9WgXcQ: 'lrc-red' }] as Record<string, string>[]) {
      mockDesktopSaveLyrics.mockClear();
      mockPickedLyrics = picked;
      await downloadTrack(track);
      expect(mockDesktopSave).toHaveBeenCalled();
      expect(mockDesktopSaveLyrics).toHaveBeenCalledTimes(files);
    }
  });

  it('downloads DASH FLAC from download-capable addons and saves LRC from active LRC provider', async () => {
    const stream: ResolvedAddonStream = {
      url: 'https://cdn.example.com/manifest.mpd',
      transport: 'dash',
      format: {
        codec: 'flac',
        kbps: 1411,
        sampleRateHz: 44100,
        bitDepth: 16,
      },
      durationSec: 213,
      configId: 'addon-1',
      sourceName: 'HiRes Addon',
      trackId: 't-1',
      belowRequest: false,
    };
    mockAddonStreamFor.mockResolvedValue(stream);
    const { init, segment } = makeSyntheticCmafFlac();
    const mpd = new TextEncoder().encode(
      `<MPD><Period><AdaptationSet><Representation id="flac" bandwidth="1411000"><SegmentTemplate initialization="init.mp4" media="seg-$Number$.mp4" startNumber="1"><SegmentTimeline><S d="4410" r="0"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        const body = url.includes('manifest.mpd') ? mpd : url.includes('init.mp4') ? init : segment;
        return { ok: true, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
      }),
    );
    mockLookupLyrics.mockResolvedValue({
      source: 'lrclib',
      label: 'LRCLIB',
      lines: [{ timeMs: 1000, text: 'Never gonna give you up', words: [], alignment: 'start', background: null, sungUntilMs: null }],
      ttml: '<tt/>',
      lrc: '[00:01.00]Never gonna give you up',
      rawFormat: 'lrc',
      wordSynced: false,
      synced: true,
    });

    await downloadTrack(track);

    expect(mockFetchTrackAudio).not.toHaveBeenCalled();
    expect(mockDesktopSave).toHaveBeenCalledWith(
      'Rick Astley - Never Gonna Give You Up',
      'flac',
      expect.any(Uint8Array),
    );
    const savedBytes = mockDesktopSave.mock.calls[0]![2] as Uint8Array;
    expect(String.fromCharCode(...savedBytes.slice(0, 4))).toBe('fLaC');
    expect(mockDesktopSaveLyrics).toHaveBeenCalledWith(
      'Rick Astley - Never Gonna Give You Up',
      'lrc',
      '[00:01.00]Never gonna give you up',
    );
  });

  it('remembers a failed source under the recording’s credits, and looks its lyrics up by them', async () => {
    const failed: string[] = [];
    const credits = { title: 'Catalogue Song', artist: 'Catalogue Artist' };
    mockAddonStreamFor.mockImplementation(async (target: { title: string; artist: string }) => {
      expect(target).toMatchObject(credits);
      // As the resolver does: a source that failed for these credits isn't offered again.
      if (getSessionFailedSources(target).has('src-1')) return null;
      failed.push('src-1');
      return { url: 'https://cdn.example.com/a.flac', transport: null, format: { codec: 'flac', kbps: null, sampleRateHz: null, bitDepth: null }, configId: 'src-1', sourceName: 'S' };
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, body: null }));
    mockFetchTrackAudio.mockResolvedValue({ bytes: new ArrayBuffer(16), mime: 'audio/mp4' });
    mockLookupLyrics.mockResolvedValue(null);

    const matchAs = { title: credits.title, artists: [{ id: null, name: credits.artist }], album: null };
    await downloadTrack({ ...track, videoId: 'audio-cut', title: 'Song (Official Video)', matchAs });

    expect(failed).toEqual(['src-1']);
    expect(mockLookupLyrics).toHaveBeenCalledWith(expect.objectContaining({ videoId: 'audio-cut', ...credits }), expect.anything());
    expect(mockDesktopSave.mock.calls[0]![0]).toBe('Rick Astley - Song (Official Video)');
  });

  it('refuses src: addon tracks cleanly when addon forbids downloads', async () => {
    mockStreamForKey.mockRejectedValue(new Error('NoDl Addon does not allow downloads'));
    await downloadTrack({ ...track, videoId: 'src:addon-2::track-9' });
    expect(mockFetchTrackAudio).not.toHaveBeenCalled();
    expect(mockDesktopSave).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith('NoDl Addon에서는 다운로드를 허용하지 않아요');
  });

  it('embeds album, artist, title, and fetched thumbnail cover into downloaded M4A bytes', async () => {
    const ftyp = makeBox('ftyp', new TextEncoder().encode('M4A \0\0\0\0'));
    const moov = makeBox('moov', makeBox('trak', makeBox('mdia', makeBox('minf', makeBox('stbl')))));
    const mdat = makeBox('mdat', new Uint8Array([1, 2, 3, 4]));
    const rawM4a = new Uint8Array(ftyp.byteLength + moov.byteLength + mdat.byteLength);
    rawM4a.set(ftyp, 0);
    rawM4a.set(moov, ftyp.byteLength);
    rawM4a.set(mdat, ftyp.byteLength + moov.byteLength);

    const jpegCover = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb]);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => jpegCover.buffer.slice(0),
      }),
    );

    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);
    mockFetchTrackLinks.mockResolvedValue({
      ...track,
      album: { id: 'MPREb_1', name: 'Whenever You Need Somebody' },
      thumbnail: 'https://lh3.googleusercontent.com/cover=w1200-h1200-l90-rj',
    });
    mockFetchTrackAudio.mockResolvedValue({
      bytes: rawM4a.buffer.slice(0),
      musicVideo: false,
      mime: 'audio/mp4',
    });

    await downloadTrack({ ...track, album: null, thumbnail: null });

    expect(mockFetchTrackLinks).toHaveBeenCalledWith(track.videoId);
    expect(mockDesktopSave).toHaveBeenCalledWith(
      'Rick Astley - Never Gonna Give You Up',
      'm4a',
      expect.any(Uint8Array),
    );
    const saved = mockDesktopSave.mock.calls[0]![2] as Uint8Array;
    const text = new TextDecoder('latin1').decode(saved);
    expect(text).toContain('Whenever You Need Somebody');
    expect(text).toContain('Rick Astley');
    expect(text).toContain('Never Gonna Give You Up');
    expect(text).toContain('covr');
  });

  // GRIFFIN: a downloaded song's artwork points into its own file, which may be gone or damaged by the next download.
  it.each([
    ['there', [0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9], 'saved'],
    ['gone', null, 'youtube'],
    ['damaged', [1, 2, 3, 4, 5], 'youtube'],
    ['a JPEG cut short', [0xff, 0xd8, 0xff, 0xe0, 0x01], 'youtube'],
    ['a PNG cut short', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01], 'youtube'],
  ] as const)('downloads a song again with its saved cover, or YouTube’s when that is %s', async (_state, savedBytes, from) => {
    const saved = 'bitchord-cover://track/Rick%20Astley%20-%20Never%20Gonna%20Give%20You%20Up.flac';
    const online = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg';
    const onlineBytes = [0xff, 0xd8, 0xff, 0xe0, 0x02];
    const requested: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      requested.push(url);
      const bytes = url === online ? onlineBytes : url === saved ? savedBytes : null;
      return bytes ? new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/jpeg' } }) : new Response(null, { status: 404 });
    }));
    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);
    mockFetchTrackLinks.mockResolvedValue({ ...track, thumbnail: online });
    const flac = new Uint8Array(4 + 4 + 34 + 2);
    flac.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
    mockFetchTrackAudio.mockResolvedValue({ bytes: flac.buffer, musicVideo: false, mime: 'audio/flac' });

    expect(await downloadTrack({ ...track, thumbnail: saved })).toBe(true);

    const written = [...(mockDesktopSave.mock.calls[0]![2] as Uint8Array)].join();
    expect(written.includes(onlineBytes.join())).toBe(from === 'youtube');
    expect(written.includes([0xff, 0xd8, 0xff, 0xe0, 0x01].join())).toBe(from === 'saved');
    expect(written.includes('1,2,3,4,5')).toBe(false);
    expect(written.includes([0x89, 0x50, 0x4e, 0x47].join())).toBe(false);
    expect(requested.includes(online)).toBe(from === 'youtube');
    expect(mockFetchTrackLinks).toHaveBeenCalledTimes(from === 'youtube' ? 1 : 0);
  });

  it('downloads remaining album tracks cleanly and lets cancelAlbumDownload abort in-flight & queued tracks', async () => {
    const albumTracks: Track[] = [
      { ...track, videoId: 'alb1', title: 'Track One', index: 1 },
      { ...track, videoId: 'alb2', title: 'Track Two', index: 2 },
      { ...track, videoId: 'alb3', title: 'Track Three', index: 3 },
    ];
    useDownloads.setState({
      downloaded: { alb1: 'C:\\Music\\BitChord\\songs\\Track One.m4a' },
    });

    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);

    const signals: AbortSignal[] = [];
    mockFetchTrackAudio.mockImplementation((_id: string, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });

    const batchPromise = downloadAlbum('MPREb_123', 'Whenever You Need Somebody', albumTracks);
    await vi.waitFor(() => {
      expect(useDownloads.getState().collections['MPREb_123']).toMatchObject({
        total: 2,
        trackIds: ['alb2', 'alb3'],
      });
      expect(signals.length).toBe(2);
      expect(collectionDownloadProgress(useDownloads.getState().collections['MPREb_123'], useDownloads.getState().active)).toBeGreaterThanOrEqual(0);
    });

    cancelAlbumDownload('MPREb_123');
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(useDownloads.getState().collections['MPREb_123']).toBeUndefined();
    await batchPromise;

    // Already-downloaded track remained preserved; cancelled tracks were never saved.
    expect(useDownloads.getState().downloaded['alb1']).toBe('C:\\Music\\BitChord\\songs\\Track One.m4a');
    expect(useDownloads.getState().downloaded['alb2']).toBeUndefined();
    expect(useDownloads.getState().downloaded['alb3']).toBeUndefined();
    expect(mockToast).toHaveBeenCalledWith('“Whenever You Need Somebody” 다운로드를 취소했어요');

    await removeAlbumDownloads('Whenever You Need Somebody', albumTracks);
    expect(mockDesktopRemove).toHaveBeenCalledWith('C:\\Music\\BitChord\\songs\\Track One.m4a');
    expect(useDownloads.getState().downloaded['alb1']).toBeUndefined();
  });

  describe('an album with a song that is also downloading on its own', () => {
    const songs = ['a', 'b', 'c'].map((videoId): Track => ({ ...track, videoId, title: videoId }));
    const batch = () => useDownloads.getState().collections['MPREb_1'];
    let audio: Record<string, Deferred<{ bytes: ArrayBuffer; mime: string }>>;
    const finish = (id: string) => audio[id]!.resolve({ bytes: new ArrayBuffer(16), mime: 'audio/mp4' });

    beforeEach(() => {
      audio = {};
      mockAddonStreamFor.mockResolvedValue(null);
      mockLookupLyrics.mockResolvedValue(null);
      mockFetchTrackAudio.mockImplementation((id: string, signal: AbortSignal) => {
        audio[id] = deferred();
        signal.addEventListener('abort', () => audio[id]!.reject(new DOMException('Aborted', 'AbortError')));
        return audio[id]!.promise;
      });
    });

    it('leaves it out, and cancelling the album leaves it running', async () => {
      const own = downloadTrack(songs[0]!);
      const album = downloadAlbum('MPREb_1', 'Album', songs);
      await vi.waitFor(() => expect(Object.keys(audio)).toEqual(['a', 'b', 'c']));
      expect(batch()).toMatchObject({ total: 2, failed: 0, trackIds: ['b', 'c'] });

      cancelAlbumDownload('MPREb_1');
      await album;
      expect(Object.keys(useDownloads.getState().active)).toEqual(['a']);
      finish('a');
      expect(await own).toBe(true);
      expect(Object.keys(useDownloads.getState().downloaded)).toEqual(['a']);
    });

    it('starts just the songs the menu counted, without looking for the saved files again', async () => {
      useDownloads.setState({ downloaded: { c: 'c.m4a' } });
      const album = downloadAlbum('MPREb_1', 'Album', songs);
      await vi.waitFor(() => expect(Object.keys(audio)).toEqual(['a', 'b']));
      expect(batch()).toMatchObject({ total: 2 });
      expect(mockDesktopExists).not.toHaveBeenCalled();
      cancelAlbumDownload('MPREb_1');
      await album;
    });

    it('doesn’t count it as failed when it starts before the album gets to it', async () => {
      const album = downloadAlbum('MPREb_1', 'Album', songs);
      await vi.waitFor(() => expect(Object.keys(audio)).toEqual(['a', 'b']));
      const own = downloadTrack(songs[2]!);
      await vi.waitFor(() => expect(audio['c']).toBeDefined());
      finish('a');
      await vi.waitFor(() => expect(batch()).toMatchObject({ total: 2, completed: 1, failed: 0, trackIds: ['a', 'b'] }));
      cancelAlbumDownload('MPREb_1');
      await album;
      finish('c');
      expect(await own).toBe(true);
    });
  });

  it('allows immediate re-download of a song or collection right after cancelling', async () => {
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    let resolveFirstFetch: (() => void) | undefined;
    let firstCall = true;
    let blockedInFetch = false;
    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);
    mockFetchTrackAudio.mockImplementation(async (_id: string, signal?: AbortSignal) => {
      if (firstCall) {
        firstCall = false;
        blockedInFetch = true;
        await new Promise<void>((resolve, reject) => {
          resolveFirstFetch = resolve;
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return {
        bytes: mp4Bytes.buffer.slice(0),
        musicVideo: false,
        mime: 'audio/mp4; codecs="mp4a.40.2"',
      };
    });

    const playlistTrack: Track = {
      videoId: 'vid-cancel-retry',
      title: 'Retry Track',
      artists: [{ id: 'UC_R', name: 'Artist' }],
      album: null,
      durationSec: 180,
      explicit: false,
      thumbnail: null,
      index: 1,
      plays: null,
    };

    const firstBatch = downloadAlbum('VLPL_retry', 'Retry Playlist', [playlistTrack]);
    await vi.waitFor(() => {
      expect(useDownloads.getState().collections['VLPL_retry']).toBeDefined();
      expect(blockedInFetch).toBe(true);
    });

    cancelAlbumDownload('VLPL_retry');
    expect(useDownloads.getState().collections['VLPL_retry']).toBeUndefined();
    expect(useDownloads.getState().active['vid-cancel-retry']).toBeUndefined();

    const retryOk = await downloadTrack(playlistTrack);
    expect(retryOk).toBe(true);
    expect(useDownloads.getState().downloaded['vid-cancel-retry']).toBeDefined();
    expect(mockToast).not.toHaveBeenCalledWith('이미 다운로드하고 있어요');

    resolveFirstFetch?.();
    await firstBatch;

    useDownloads.setState({ downloaded: {}, meta: {}, active: {} });
    firstCall = true;
    blockedInFetch = false;
    const firstSingle = downloadTrack(playlistTrack);
    await vi.waitFor(() => {
      expect(blockedInFetch).toBe(true);
    });
    cancelDownload('vid-cancel-retry');
    expect(useDownloads.getState().active['vid-cancel-retry']).toBeUndefined();

    const secondSingleOk = await downloadTrack(playlistTrack);
    expect(secondSingleOk).toBe(true);
    expect(useDownloads.getState().downloaded['vid-cancel-retry']).toBeDefined();
    resolveFirstFetch?.();
    await firstSingle;
  });

  it('waits for an in-flight cancelled save and removes the cancelled file instead of creating duplicates (P2-6)', async () => {
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);
    mockFetchTrackAudio.mockResolvedValue({
      bytes: mp4Bytes.buffer.slice(0),
      musicVideo: false,
      mime: 'audio/mp4; codecs="mp4a.40.2"',
    });

    let resolveFirstSave!: (path: string) => void;
    let saveCalls = 0;
    let inFlightSaves = 0;
    let maxConcurrentSaves = 0;

    mockDesktopSave.mockImplementation(async (name: string, ext: string) => {
      saveCalls++;
      inFlightSaves++;
      maxConcurrentSaves = Math.max(maxConcurrentSaves, inFlightSaves);
      const callNum = saveCalls;
      if (callNum === 1) {
        const path = await new Promise<string>((resolve) => {
          resolveFirstSave = resolve;
        });
        inFlightSaves--;
        return path;
      }
      inFlightSaves--;
      return `C:\\Music\\Griffin\\songs\\${name}.${ext}`;
    });

    const track: Track = {
      videoId: 'vid-save-race',
      title: 'Race Track',
      artists: [{ id: 'UC_SR', name: 'Artist' }],
      album: null,
      durationSec: 180,
      explicit: false,
      thumbnail: null,
      index: 1,
      plays: null,
    };

    const firstDownload = downloadTrack(track);
    await vi.waitFor(() => {
      expect(saveCalls).toBe(1);
    });

    // Cancel while save #1 is writing to disk, then immediately start download #2.
    cancelDownload('vid-save-race');
    const secondDownload = downloadTrack(track);
    await new Promise((r) => setTimeout(r, 20));
    // Download #2 must wait for save #1 to settle before invoking desktop.downloads.save again!
    expect(saveCalls).toBe(1);

    // Finish save #1 -> cancelled save must delete its file and NOT mark downloaded.
    resolveFirstSave('C:\\Music\\Griffin\\songs\\Artist - Race Track.cancelled.m4a');

    const [firstOk, secondOk] = await Promise.all([firstDownload, secondDownload]);
    expect(firstOk).toBe(false);
    expect(secondOk).toBe(true);
    expect(maxConcurrentSaves).toBe(1);
    expect(mockDesktopRemove).toHaveBeenCalledWith('C:\\Music\\Griffin\\songs\\Artist - Race Track.cancelled.m4a');
    expect(useDownloads.getState().downloaded['vid-save-race']).toBe('C:\\Music\\Griffin\\songs\\Artist - Race Track.m4a');

    // Also verify cancelling during save WITHOUT re-downloading cleans up the file and leaves downloaded empty.
    useDownloads.setState({ downloaded: {}, meta: {}, active: {} });
    mockDesktopRemove.mockClear();
    saveCalls = 0;
    const cancelOnly = downloadTrack(track);
    await vi.waitFor(() => {
      expect(saveCalls).toBe(1);
    });
    cancelDownload('vid-save-race');
    resolveFirstSave('C:\\Music\\Griffin\\songs\\Artist - Race Track.orphan.m4a');
    expect(await cancelOnly).toBe(false);
    expect(mockDesktopRemove).toHaveBeenCalledWith('C:\\Music\\Griffin\\songs\\Artist - Race Track.orphan.m4a');
    expect(useDownloads.getState().downloaded['vid-save-race']).toBeUndefined();
  });

  it('shows localized Korean 해요체 toasts for download lifecycle, failure, and removal', async () => {
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);
    mockFetchTrackAudio.mockResolvedValue({
      bytes: mp4Bytes.buffer.slice(0),
      musicVideo: false,
      mime: 'audio/mp4',
    });

    try {
      setLocale('ko');
      await downloadTrack(track);
      expect(mockToast).toHaveBeenCalledWith('“Never Gonna Give You Up” 다운로드하고 있어요…');
      expect(mockToast).toHaveBeenCalledWith(
        '“Rick Astley - Never Gonna Give You Up” 다운로드를 완료했어요',
        expect.objectContaining({ label: '보기' }),
        5000,
      );

      mockToast.mockClear();
      await removeDownloadedTrack(track.videoId);
      expect(mockToast).toHaveBeenCalledWith('다운로드를 삭제했어요');

      // Failure toast + failure status label
      mockToast.mockClear();
      mockFetchTrackAudio.mockRejectedValueOnce(new Error('network boom'));
      await downloadTrack(track);
      expect(mockToast).toHaveBeenCalledWith('이 곡을 다운로드하지 못했어요');
      expect(useDownloads.getState().failed[track.videoId]).toBe('다운로드 실패');

      // Album batch start, completion, already downloaded, partial completion, and removal
      mockToast.mockClear();
      const albumTracks: Track[] = [
        { ...track, videoId: 'ko-alb-1', title: 'Song 1', index: 1 },
        { ...track, videoId: 'ko-alb-2', title: 'Song 2', index: 2 },
      ];
      await downloadAlbum('MPREb_KO', 'Whenever You Need Somebody', albumTracks);
      expect(mockToast).toHaveBeenCalledWith('“Whenever You Need Somebody” 2곡을 다운로드하고 있어요…');
      expect(mockToast).toHaveBeenCalledWith('“Whenever You Need Somebody” 다운로드를 완료했어요');

      mockToast.mockClear();
      await downloadAlbum('MPREb_KO', 'Whenever You Need Somebody', albumTracks);
      expect(mockToast).toHaveBeenCalledWith('“Whenever You Need Somebody” 다운로드는 이미 완료됐어요');

      mockToast.mockClear();
      await removeAlbumDownloads('Whenever You Need Somebody', albumTracks);
      expect(mockToast).toHaveBeenCalledWith('“Whenever You Need Somebody” 다운로드를 삭제했어요');

      // Partial album completion
      mockToast.mockClear();
      mockFetchTrackAudio
        .mockResolvedValueOnce({ bytes: mp4Bytes.buffer.slice(0), musicVideo: false, mime: 'audio/mp4' })
        .mockRejectedValueOnce(new Error('second failed'));
      await downloadAlbum('MPREb_PARTIAL', 'Partial Album', albumTracks);
      expect(mockToast).toHaveBeenCalledWith('“Partial Album” 2곡 중 1곡을 다운로드했어요');

      // English locale stays supported via i18n
      mockToast.mockClear();
      setLocale('en');
      await removeDownloadedTrack('ko-alb-1');
      expect(mockToast).toHaveBeenCalledWith('Deleted the download');
    } finally {
      setLocale('ko');
    }
  });
});

describe('TrackMenu download UI lifecycle', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
  });

  it('keeps menu open on Download click, shows percentage, transitions to Downloaded, and auto-collapses', async () => {
    let finishDownload!: () => void;
    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue(null);
    mockFetchTrackAudio.mockImplementation(
      (_id: string, _signal: AbortSignal, opts: { onProgress?: (r: number, t: number) => void }) =>
        new Promise((resolve) => {
          opts.onProgress?.(45, 100);
          finishDownload = () =>
            resolve({
              bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]).buffer,
              musicVideo: false,
              mime: 'audio/mp4',
            });
        }),
    );

    const onOpenChange = vi.fn();
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TrackMenu track={track} onOpenChange={onOpenChange} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    act(() => (host.querySelector('button[aria-label="Never Gonna Give You Up 추가 옵션"]') as HTMLButtonElement).click());
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

    const dlBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('다운로드'),
    ) as HTMLButtonElement;
    await act(async () => {
      dlBtn.click();
      await Promise.resolve();
    });

    // Menu remains open showing Downloading + percentage (using neutral primary/white, not red)
    const openMenu = document.body.querySelector('[role="menu"]');
    expect(openMenu).not.toBeNull();
    expect(openMenu!.textContent).toContain('다운로드 중');
    expect(openMenu!.textContent).toContain('45%');
    expect(openMenu!.querySelector('.text-key')).toBeNull();

    // Finish download -> shows Downloaded (white/primary) then auto-collapses after 850ms
    await act(async () => {
      finishDownload();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    const completedMenu = document.body.querySelector('[role="menu"]');
    expect(completedMenu?.textContent).toContain('다운로드됨');
    expect(completedMenu?.textContent).toContain('삭제');
    expect(completedMenu?.textContent).not.toContain('제거');
    expect(completedMenu?.querySelector('.text-key')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it('honors Download Quality options and Download Lyrics / Animated Song Art toggles', async () => {
    const rawM4a = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]).buffer;
    mockAddonStreamFor.mockResolvedValue(null);
    mockLookupLyrics.mockResolvedValue({
      source: 'lrclib',
      label: 'LRCLIB',
      lines: [{ timeMs: 1000, text: 'Line', words: [], alignment: 'start', background: null, sungUntilMs: null }],
      ttml: '<tt/>',
      lrc: '[00:01.00]Line',
      rawFormat: 'lrc',
      wordSynced: false,
      synced: true,
    });
    mockFetchTrackAudio.mockResolvedValue({ bytes: rawM4a.slice(0), musicVideo: false, mime: 'audio/mp4' });

    // Standard quality skips addons and caps bitrate to ~128 kbps; Download Lyrics disabled skips lyrics sidecar.
    setDownloadSettings({ quality: 'standard', downloadLyrics: false, downloadAnimatedArt: false });
    await downloadTrack(track);
    expect(mockAddonStreamFor).not.toHaveBeenCalled();
    expect(mockFetchTrackAudio).toHaveBeenCalledWith(
      track.videoId,
      expect.any(AbortSignal),
      expect.objectContaining({ preferM4a: true, maxBitrate: 160_000 }),
    );
    expect(mockLookupLyrics).not.toHaveBeenCalled();
    expect(mockDesktopSaveLyrics).not.toHaveBeenCalled();
    expect(mockDownloadAnimatedSongArt).not.toHaveBeenCalled();

    // Lossless quality asks the addons (and keeps only a lossless answer); Animated art ON saves one tagged MP4 per album into thumbnails.
    useDownloads.setState({ downloaded: {} });
    setDownloadSettings({ quality: 'lossless', downloadLyrics: true, downloadAnimatedArt: true });
    mockDownloadAnimatedSongArt.mockResolvedValue({ bytes: new Uint8Array([0, 0, 0, 12]), ext: 'mp4' });
    await downloadTrack(track);
    expect(mockAddonStreamFor).toHaveBeenCalledWith(expect.any(Object), expect.any(AbortSignal), { forDownload: true, requireLossless: true });
    expect(mockDesktopSaveLyrics).toHaveBeenCalled();
    expect(mockDesktopSaveAnimatedArt).toHaveBeenCalledWith(
      'Rick Astley - Whenever You Need Somebody',
      'mp4',
      expect.any(Uint8Array),
    );

    // Downloading another track from the same album reuses the saved album animated art without re-downloading.
    mockDownloadAnimatedSongArt.mockClear();
    mockDesktopSaveAnimatedArt.mockClear();
    mockDesktopFindAnimatedArt.mockResolvedValue({
      fileName: 'Rick Astley - Whenever You Need Somebody.mp4',
      ext: 'mp4',
      url: 'bitchord-thumb://track/Rick%20Astley%20-%20Whenever%20You%20Need%20Somebody.mp4',
    });
    const secondAlbumTrack: Track = {
      ...track,
      videoId: 'vid-same-album-2',
      title: 'Together Forever',
    };
    await downloadTrack(secondAlbumTrack);
    expect(mockDownloadAnimatedSongArt).not.toHaveBeenCalled();
    expect(mockDesktopSaveAnimatedArt).not.toHaveBeenCalled();
    expect(useDownloads.getState().meta['vid-same-album-2']?.animatedArtExt).toBe('mp4');
  });

  it('renders DownloadsSettingsPage with Download Lyrics ON and Animated Song Art OFF by default', () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <DownloadsSettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(host.textContent).toContain('다운로드 음질');
    expect(host.textContent).toContain('가사 함께 다운로드');
    expect(host.textContent).toContain('움직이는 커버 다운로드');

    const switches = Array.from(host.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    expect(switches).toHaveLength(2);
    expect(switches[0]!.checked).toBe(true);
    expect(switches[1]!.checked).toBe(false);

    act(() => {
      switches[0]!.click();
      switches[1]!.click();
    });
    expect(useDownloadSettings.getState()).toMatchObject({
      downloadLyrics: false,
      downloadAnimatedArt: true,
    });
  });
});
