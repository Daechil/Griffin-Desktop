import { describe, expect, it } from 'vitest';
import { buildAudioPipeline, calculateStageActivation, formatChannels, formatSampleRate, type AudioPipelineInput } from './audioPipeline';

const baseRuntime = {
  webAudioActive: true,
  audioContextState: 'running' as const,
  outputSampleRateHz: 48000,
  baseLatencyMs: 10,
  outputLatencyMs: 22,
  sinkId: 'default',
  bufferedAheadSec: 18.4,
  playbackRate: 1,
  deckGain: 1,
};

function makeInput(overrides: Partial<AudioPipelineInput> = {}): AudioPipelineInput {
  return {
    nowPlaying: {
      title: 'Test Track',
      stream: {
        codec: 'Opus',
        itag: '251',
        bitrateKbps: 140,
        sampleRateHz: 48000,
        channels: 2,
        bitDepth: null,
        mode: 'SABR',
        client: 'WEB_REMIX',
      },
      format: '251 opus 140kbps',
      loudnessDb: -7.2,
    },
    upgrading: false,
    runtime: baseRuntime,
    volume: 1,
    muted: false,
    crossfadeSec: 0,
    automix: false,
    automixBars: 8,
    mixing: false,
    outputDeviceLabel: 'Speakers (Realtek Audio)',
    platform: 'win32',
    isDesktop: true,
    ...overrides,
  };
}

describe('format helpers', () => {
  it('formats sample rates and channel counts accurately', () => {
    expect(formatSampleRate(44100)).toBe('44.1 kHz');
    expect(formatSampleRate(48000)).toBe('48.0 kHz');
    expect(formatSampleRate(96000)).toBe('96.0 kHz');
    expect(formatSampleRate(null)).toBe('—');
    expect(formatChannels(1)).toBe('모노');
    expect(formatChannels(2)).toBe('스테레오');
    expect(formatChannels(6)).toBe('6채널 (서라운드)');
  });
});

describe('buildAudioPipeline', () => {
  it('reports lossy YouTube playback honestly', () => {
    const model = buildAudioPipeline(makeInput());
    expect(model.subtitle).toBe('Opus · 48.0 kHz');
    expect(model.stages).toHaveLength(5);

    const track = model.stages[0]!.rows;
    expect(track.find((r) => r.label === '소스')?.value).toBe('YouTube (WEB_REMIX)');
    expect(track.find((r) => r.label === '포맷')?.value).toBe('Opus (itag 251)');
    expect(track.find((r) => r.label === '비트 심도')?.value).toBe('—');
    expect(track.find((r) => r.label === 'PCM 레이트')?.value).toBe('—');

    const resampler = model.stages[2]!.rows;
    expect(resampler.find((r) => r.label === '입출력 레이트')?.value).toBe('48.0 kHz → 48.0 kHz');
    expect(resampler.find((r) => r.label === '품질')?.value).toBe('패스스루');

    const dsp = model.stages[3]!.rows;
    expect(dsp.find((r) => r.label === 'Bit-Exact')?.value).toBe('아니요 — 손실 압축 음원이에요');
    expect(dsp.find((r) => r.label === '지연 시간')?.value).toBe('32 ms');
  });

  it.each([
    ['AAC', '고음질 · AAC · 44.1 kHz'],
    ['FLAC', 'Lossless · 16-bit · 44.1 kHz'],
  ])('names a bit depth under the title only for lossless audio (%s)', (codec, subtitle) => {
    const { nowPlaying } = makeInput();
    const stream = { ...nowPlaying!.stream!, codec, bitDepth: 16, bitrateKbps: 320, sampleRateHz: 44100 };
    expect(buildAudioPipeline(makeInput({ nowPlaying: { ...nowPlaying!, stream } })).subtitle).toBe(subtitle);
  });

  it('computes Hi-Res Lossless PCM rate and flags sample-rate mismatch', () => {
    const model = buildAudioPipeline(
      makeInput({
        nowPlaying: {
          title: 'Hi-Res Track',
          stream: {
            codec: 'FLAC',
            itag: null,
            bitrateKbps: 3120,
            sampleRateHz: 96000,
            channels: 2,
            bitDepth: 24,
            mode: 'addon',
            client: 'Tidal',
          },
          format: 'FLAC 24-bit 96 kHz',
          loudnessDb: null,
        },
      }),
    );

    expect(model.subtitle).toBe('Hi-Res Lossless · 24-bit · 96.0 kHz');
    const track = model.stages[0]!.rows;
    expect(track.find((r) => r.label === '비트 심도')?.value).toBe('24-bit');
    expect(track.find((r) => r.label === 'PCM 레이트')?.value).toBe('4608 kbps');

    const resampler = model.stages[2]!.rows;
    expect(resampler.find((r) => r.label === '품질')?.value).toBe('리샘플링됨');

    const dsp = model.stages[3]!.rows;
    expect(dsp.find((r) => r.label === 'Bit-Exact')?.value).toBe('아니요 — 리샘플링됨 (96.0 kHz → 48.0 kHz)');
  });

  it('reports digital volume reduction before shared-mixer caveat on matched lossless', () => {
    const model = buildAudioPipeline(
      makeInput({
        volume: 0.72,
        nowPlaying: {
          title: 'Matched Lossless',
          stream: {
            codec: 'FLAC',
            itag: null,
            bitrateKbps: 1411,
            sampleRateHz: 48000,
            channels: 2,
            bitDepth: 16,
            mode: 'addon',
            client: 'Qobuz',
          },
          format: null,
          loudnessDb: null,
        },
      }),
    );
    const dsp = model.stages[3]!.rows;
    expect(dsp.find((r) => r.label === 'Bit-Exact')?.value).toBe('아니요 — 디지털 볼륨 조절 중이에요 (72%)');
  });

  it('labels local downloaded tracks as Local Storage in the pipeline source row', () => {
    const model = buildAudioPipeline(
      makeInput({
        nowPlaying: {
          title: 'Offline FLAC',
          stream: {
            codec: 'FLAC',
            itag: null,
            bitrateKbps: 998,
            sampleRateHz: 44100,
            channels: 2,
            bitDepth: 16,
            mode: 'local',
            client: 'Local Storage',
          },
          format: 'FLAC 998kbps',
          loudnessDb: null,
        },
      }),
    );
    const track = model.stages[0]!.rows;
    expect(track.find((r) => r.label === '소스')?.value).toBe('로컬 저장소');
  });

  it('peaks node activation when the pulse passes the node center and stays 0 when paused', () => {
    expect(calculateStageActivation(100, 20, 300, 0.5, 0)).toBe(0);
    const midProgress = ((100 - 20) / (300 - 20)) * 0.85;
    const atNode = calculateStageActivation(100, 20, 300, midProgress, 1);
    const farFromNode = calculateStageActivation(260, 20, 300, midProgress, 1);
    expect(atNode).toBeGreaterThan(0.95);
    expect(farFromNode).toBe(0);
  });

  it('reports Bit-Exact WASAPI Exclusive hardware pass-through when exclusive mode drives a lossless stream', () => {
    const model = buildAudioPipeline(
      makeInput({
        nowPlaying: {
          title: 'Hi-Res Track',
          stream: {
            codec: 'FLAC',
            itag: null,
            bitrateKbps: 2800,
            sampleRateHz: 96000,
            channels: 2,
            bitDepth: 24,
            mode: 'addon',
            client: 'Lossless Addon',
          },
          format: 'FLAC 24-bit / 96kHz',
          loudnessDb: null,
        },
        volume: 0.4,
        crossfadeSec: 6,
        runtime: {
          ...baseRuntime,
          webAudioActive: false,
          outputSampleRateHz: 96000,
          exclusive: {
            active: true,
            paused: false,
            ended: false,
            deviceLost: false,
            deviceId: 'usb-dac',
            deviceName: 'Speakers (Topping DX3 Pro+)',
            currentTimeSec: 12,
            durationSec: 210,
            sourceSampleRateHz: 96000,
            sourceBitDepth: 24,
            sourceChannels: 2,
            outputSampleRateHz: 96000,
            outputBitDepth: 24,
            outputContainerBits: 32,
            bufferFrames: 960,
            latencyMs: 10,
            error: '',
          },
        },
      }),
    );

    const decoder = model.stages.find((s) => s.id === 'decoder')!;
    const resampler = model.stages.find((s) => s.id === 'resampler')!;
    const dsp = model.stages.find((s) => s.id === 'dsp')!;
    const output = model.stages.find((s) => s.id === 'output')!;

    expect(decoder.rows.find((r) => r.label === '디코더')?.value).toBe('Windows Media Foundation (Native)');
    expect(resampler.rows.find((r) => r.label === '품질')).toEqual({
      label: '품질',
      value: 'Bit-Exact 패스스루',
      accent: 'good',
    });
    expect(dsp.rows.find((r) => r.label === '출력 게인')?.value).toBe('우회 (유니티 100%)');
    expect(dsp.rows.find((r) => r.label === '출력 API')?.value).toBe('WASAPI Exclusive');
    expect(dsp.rows.find((r) => r.label === 'Bit-Exact')).toEqual({
      label: 'Bit-Exact',
      value: '예 — WASAPI Exclusive (24-bit · 96.0 kHz)',
      accent: 'good',
    });
    expect(output.rows.find((r) => r.label === '장치')?.value).toBe('Speakers (Topping DX3 Pro+)');
    expect(output.rows.find((r) => r.label === '전송 경로')?.value).toBe('Windows WASAPI Exclusive · 직접 하드웨어');
  });
});
