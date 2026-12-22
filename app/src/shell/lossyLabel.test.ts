// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { addonCodecName } from '@/playback/youtube/engine';
import { buildAudioPipeline, type AudioPipelineInput } from './audioPipeline';
import { qualityOf } from './quality';

const streamOf = (codec: string, bitDepth: number | null) => ({
  codec,
  itag: null,
  bitrateKbps: 320,
  sampleRateHz: 44_100,
  channels: 2,
  bitDepth,
  mode: 'addon' as const,
  client: 'Unified',
});

const inputOf = (stream: ReturnType<typeof streamOf>): AudioPipelineInput => ({
  nowPlaying: { title: 't', stream, format: stream.codec, loudnessDb: null },
  upgrading: false,
  runtime: {
    webAudioActive: true,
    audioContextState: 'running',
    outputSampleRateHz: 44_100,
    baseLatencyMs: 10,
    outputLatencyMs: 20,
    sinkId: 'default',
    bufferedAheadSec: 10,
    playbackRate: 1,
    deckGain: 1,
  },
  volume: 1,
  muted: false,
  crossfadeSec: 0,
  automix: false,
  automixBars: 8,
  mixing: false,
  outputDeviceLabel: null,
  platform: 'win32',
  isDesktop: true,
});

/** AAC and MP3 streams that report a bit depth, as addons and exclusive sessions do. */
describe('lossy audio is never labelled Lossless for reporting a bit depth', () => {
  for (const codec of ['AAC', 'MP3']) {
    const stream = streamOf(codec, 16);

    it(`${codec}: badge`, () => expect(qualityOf(stream, false)).toBe('high'));

    it(`${codec}: audio pipeline dialog`, () => {
      const model = buildAudioPipeline(inputOf(stream));
      const text = JSON.stringify(model);
      expect(text).not.toContain('Lossless');
      expect(text).not.toContain('무손실');
      const rows = model.stages.flatMap((stage) => stage.rows);
      expect(rows.find((row) => row.label === '비트 심도')?.value).toBe('—');
    });
  }
});

describe('a source that names only its container', () => {
  it.each([24, null])('is called neither lossy nor lossless (bit depth %s)', (bitDepth) => {
    const text = JSON.stringify(buildAudioPipeline(inputOf(streamOf('MP4', bitDepth))));
    expect(text).toContain('알 수 없음');
    expect(text).not.toContain('손실');
  });

  it('goes by the codec the player decodes, when it knows', () => {
    expect(addonCodecName('mp4', 'fLaC')).toBe('FLAC');
    expect(addonCodecName('mp4', 'mp4a.40.2')).toBe('AAC');
    expect(addonCodecName('mp4', null)).toBe('MP4');
    expect(addonCodecName('flac', 'mp4a.40.2')).toBe('FLAC');
  });
});
