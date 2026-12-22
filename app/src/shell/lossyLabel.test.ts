import { describe, expect, it } from 'vitest';
import { buildAudioPipeline, type AudioPipelineInput } from './audioPipeline';
import { qualityOf } from './quality';

/** AAC and MP3 streams that report a bit depth, as addons and exclusive sessions do. */
describe('lossy audio is never labelled Lossless for reporting a bit depth', () => {
  for (const codec of ['AAC', 'MP3']) {
    const stream = { codec, itag: null, bitrateKbps: 320, sampleRateHz: 44_100, channels: 2, bitDepth: 16, mode: 'addon' as const, client: 'Unified' };

    it(`${codec}: badge`, () => expect(qualityOf(stream, false)).toBe('high'));

    it(`${codec}: audio pipeline dialog`, () => {
      const input: AudioPipelineInput = {
        nowPlaying: { title: 't', stream, format: codec, loudnessDb: null },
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
      };
      const model = buildAudioPipeline(input);
      const text = JSON.stringify(model);
      expect(text).not.toContain('Lossless');
      expect(text).not.toContain('무손실');
      const rows = model.stages.flatMap((stage) => stage.rows);
      expect(rows.find((row) => row.label === '비트 심도')?.value).toBe('—');
    });
  }
});
