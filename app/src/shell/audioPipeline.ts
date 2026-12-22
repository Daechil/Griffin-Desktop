import { isContainerOnly } from '@/addons/format';
import { fallbackExclusiveCapabilities } from '@/desktop';
import { qualityOf } from '@/shell/quality';
import type { AudioPipelineRuntime, NowPlaying } from '@/state/player';
// GRIFFIN: i18n
import { t } from '@/i18n';

export interface PipelineRow {
  label: string;
  value: string;
  accent?: 'good' | 'muted';
}

export type PipelineStageId = 'track' | 'decoder' | 'resampler' | 'dsp' | 'output';

export interface PipelineStage {
  id: PipelineStageId;
  title: string;
  rows: PipelineRow[];
}

export interface AudioPipelineModel {
  subtitle: string;
  stages: PipelineStage[];
}

export interface AudioPipelineInput {
  nowPlaying: Pick<NowPlaying, 'title' | 'stream' | 'format' | 'loudnessDb'> | null;
  upgrading: boolean;
  runtime: AudioPipelineRuntime;
  volume: number;
  muted: boolean;
  crossfadeSec: number;
  automix: boolean;
  automixBars: number;
  mixing: boolean;
  outputDeviceLabel: string | null;
  platform: string | null;
  isDesktop: boolean;
}

const LOSSLESS_CODECS = new Set(['FLAC', 'ALAC', 'WAV', 'PCM', 'AIFF', 'APE', 'WV', 'DSD', 'DSF', 'DFF', 'MLP', 'TRUEHD']);

export function formatSampleRate(hz: number | null | undefined): string {
  if (!hz || !Number.isFinite(hz) || hz <= 0) return '—';
  const khz = hz / 1000;
  return Number.isInteger(khz) ? `${khz}.0 kHz` : `${khz.toFixed(1)} kHz`;
}

export function formatChannels(channels: number | null | undefined): string {
  if (!channels || !Number.isFinite(channels) || channels <= 0) return '—';
  if (channels === 1) return t('stats.mono');
  if (channels === 2) return t('stats.stereo');
  return t('pipeline.surround', { count: channels });
}

/** Null when only the container is known, which says neither. */
function isLosslessCodec(codec: string | null | undefined, bitDepth: number | null | undefined): boolean | null {
  if (isContainerOnly(codec)) return null;
  // GRIFFIN: upstream BitChord-PC 51ab086b — a known codec decides; a bit depth only counts when
  // the codec is unknown, since addons and exclusive sessions report one for lossy streams too.
  if (codec?.trim()) return LOSSLESS_CODECS.has(codec.trim().toUpperCase());
  return typeof bitDepth === 'number' && bitDepth > 0;
}

function transportLabel(isDesktop: boolean, platform: string | null): string {
  if (!isDesktop) return t('pipeline.browserAudio');
  switch (platform) {
    case 'win32':
      return 'Electron · Windows';
    case 'darwin':
      return 'Electron · macOS';
    case 'linux':
      return 'Electron · Linux';
    default:
      return platform ? `Electron · ${platform}` : t('pipeline.electronDesktop');
  }
}

function qualitySubtitle(input: AudioPipelineInput): string {
  const { nowPlaying, upgrading } = input;
  const stream = nowPlaying?.stream ?? null;
  if (upgrading && !stream) return `${t('quality.upgrading')}…`;
  if (!stream) return t('pipeline.playbackSignalPath');

  const tier = qualityOf(stream, upgrading);
  const tierName =
    tier === 'upgrading'
      ? t('quality.upgrading')
      : tier === 'dolby'
        ? t('quality.dolby')
        : tier === 'hi-res'
          ? t('quality.hiRes')
          : tier === 'lossless'
            ? t('quality.lossless')
            : tier === 'high'
              ? t('quality.high')
              : (stream.codec ?? t('pipeline.audio'));

  const details: string[] = [];
  // GRIFFIN: as the Bit Depth row: a lossy stream has none, whatever its source reports.
  if (stream.bitDepth && isLosslessCodec(stream.codec, stream.bitDepth) !== false) details.push(`${stream.bitDepth}-bit`);
  else if (stream.codec && tierName !== stream.codec) details.push(stream.codec);
  if (stream.sampleRateHz) details.push(formatSampleRate(stream.sampleRateHz));

  return details.length > 0 ? `${tierName} · ${details.join(' · ')}` : tierName;
}

function bitExactVerdict(input: AudioPipelineInput): string {
  const { nowPlaying, runtime, volume, muted, mixing, platform } = input;
  const stream = nowPlaying?.stream ?? null;
  if (!stream) return '—';
  const lossless = isLosslessCodec(stream.codec, stream.bitDepth);
  if (lossless === null) return t('pipeline.verdictUnknown');
  const ext = runtime.exclusive;
  if (ext?.active) {
    const caps = fallbackExclusiveCapabilities(platform);
    if (!lossless) {
      return t('pipeline.verdictPassThrough', {
        codec: stream.codec ?? t('pipeline.verdictSourceFallback'),
        backend: caps.backendLabel,
      });
    }
    return t('pipeline.verdictYes', {
      backend: caps.backendLabel,
      bits: ext.outputBitDepth,
      rate: formatSampleRate(ext.outputSampleRateHz),
    });
  }
  if (!lossless) {
    return t('pipeline.verdictLossy');
  }
  if (muted) return t('pipeline.verdictMuted');
  const volumePct = Math.round(Math.min(1, Math.max(0, volume)) * 100);
  if (volumePct < 100) return t('pipeline.verdictVolume', { pct: volumePct });
  if (mixing || runtime.deckGain < 0.999) return t('pipeline.verdictMixGain');
  if (runtime.playbackRate != null && Math.abs(runtime.playbackRate - 1) > 0.001) {
    return t('pipeline.verdictRateNudge');
  }
  if (runtime.exclusiveFallbackReason) {
    return t('pipeline.verdictFallback', { reason: runtime.exclusiveFallbackReason });
  }
  if (
    runtime.outputSampleRateHz != null &&
    stream.sampleRateHz != null &&
    runtime.outputSampleRateHz !== stream.sampleRateHz
  ) {
    return t('pipeline.verdictResampled', {
      from: formatSampleRate(stream.sampleRateHz),
      to: formatSampleRate(runtime.outputSampleRateHz),
    });
  }
  return runtime.webAudioActive ? t('pipeline.verdictWebAudio') : t('pipeline.verdictSharedMixer');
}

export function buildAudioPipeline(input: AudioPipelineInput): AudioPipelineModel {
  const { nowPlaying, runtime, volume, muted, crossfadeSec, automix, automixBars, mixing } = input;
  const stream = nowPlaying?.stream ?? null;
  const lossless = isLosslessCodec(stream?.codec, stream?.bitDepth);
  const ext = runtime.exclusive?.active ? runtime.exclusive : null;
  const caps = fallbackExclusiveCapabilities(input.platform);

  const sourceValue = !stream
    ? '—'
    : stream.mode === 'local'
      ? t('stats.localStorage')
      : stream.mode === 'addon'
        ? stream.client
        : `YouTube (${stream.client})`;

  const formatValue = !stream
    ? '—'
    : stream.codec && stream.itag
      ? `${stream.codec} (itag ${stream.itag})`
      : (stream.codec ?? nowPlaying?.format ?? '—');

  const bitDepthValue = lossless !== false && stream?.bitDepth ? `${stream.bitDepth}-bit` : '—';
  const sampleRateValue = formatSampleRate(stream?.sampleRateHz);
  const bitrateValue = stream?.bitrateKbps ? `${stream.bitrateKbps} kbps` : '—';
  const pcmRateValue =
    stream?.sampleRateHz && stream?.bitDepth && stream?.channels
      ? `${Math.round((stream.sampleRateHz * stream.bitDepth * stream.channels) / 1000)} kbps`
      : '—';
  const channelsValue = formatChannels(stream?.channels);

  const decoderValue = !stream
    ? '—'
    : ext
      ? caps.decoderLabel
      : stream.mode === 'SABR'
        ? 'Shaka SABR / Chromium'
        : stream.mode === 'direct'
          ? 'Shaka DASH / Chromium'
          : 'Chromium Media Engine';
  const decoderOutValue = !stream
    ? '—'
    : ext
      ? `${ext.outputBitDepth}-bit Integer PCM`
      : runtime.webAudioActive
        ? 'Float32 PCM'
        : 'System PCM';

  const inRate = formatSampleRate(ext ? ext.sourceSampleRateHz : stream?.sampleRateHz);
  const outRate = ext
    ? formatSampleRate(ext.outputSampleRateHz)
    : runtime.outputSampleRateHz
      ? formatSampleRate(runtime.outputSampleRateHz)
      : stream
        ? t('pipeline.system')
        : '—';
  const ioRateValue = !stream ? '—' : `${inRate} → ${outRate}`;
  const bothRatesKnown = Boolean((ext ? ext.sourceSampleRateHz : stream?.sampleRateHz) && runtime.outputSampleRateHz);
  const ratesMatch = ext
    ? ext.sourceSampleRateHz === ext.outputSampleRateHz
    : bothRatesKnown && stream!.sampleRateHz === runtime.outputSampleRateHz;
  const resamplerType = !stream
    ? '—'
    : ext
      ? t('pipeline.resamplerHardware')
      : !runtime.webAudioActive
        ? t('pipeline.resamplerOsMixer')
        : ratesMatch
          ? t('pipeline.resamplerPassthrough')
          : 'Web Audio SRC';
  const resamplerQuality = !stream || !bothRatesKnown
    ? '—'
    : ext
      ? t('pipeline.resamplerQualityBitExact')
      : ratesMatch
        ? t('pipeline.resamplerQualityPassthrough')
        : t('pipeline.resamplerQualityResampled');

  const dspFormat = !stream
    ? '—'
    : ext
      ? t('pipeline.dspInteger', { bits: ext.outputBitDepth, container: ext.outputContainerBits })
      : runtime.webAudioActive
        ? 'Float32 PCM'
        : t('pipeline.dspSystemMixer');
  const loudnessValue = ext
    ? t('pipeline.loudnessBypassed')
    : nowPlaying?.loudnessDb != null
      ? t('pipeline.loudnessSource', {
          db: `${nowPlaying.loudnessDb >= 0 ? '+' : ''}${nowPlaying.loudnessDb.toFixed(1)}`,
        })
      : t('pipeline.loudnessFlat');
  const blendValue = ext
    ? t('pipeline.blendExclusive')
    : mixing
      ? t('pipeline.blendLoopMix')
      : runtime.deckGain < 0.999
        ? t('pipeline.blendCrossfadeActive')
        : automix
          ? t('pipeline.blendAutomixBars', { bars: automixBars })
          : crossfadeSec > 0
            ? t('pipeline.blendCrossfadeSec', { sec: crossfadeSec })
            : t('pipeline.bypassed');
  const gainValue = ext
    ? muted
      ? t('pipeline.gainMutedHw')
      : t('pipeline.gainUnity')
    : muted
      ? t('pipeline.gainMuted')
      : `${Math.round(Math.min(1, Math.max(0, volume)) * 100)}%`;
  const latencyTotalMs = ext
    ? Math.round(ext.latencyMs)
    : runtime.outputLatencyMs != null || runtime.baseLatencyMs != null
      ? (runtime.outputLatencyMs ?? 0) + (runtime.baseLatencyMs ?? 0)
      : null;
  const latencyValue = ext
    ? t('pipeline.latencyFrames', { ms: ext.latencyMs.toFixed(1), frames: ext.bufferFrames })
    : latencyTotalMs != null
      ? `${latencyTotalMs} ms`
      : runtime.bufferedAheadSec != null
        ? t('pipeline.latencyBuffered', { sec: runtime.bufferedAheadSec.toFixed(1) })
        : '—';
  const outputApi = ext ? caps.backendLabel : runtime.webAudioActive ? 'Web Audio API' : 'HTMLAudioElement';
  const bitExactGood = Boolean(ext && isLosslessCodec(stream?.codec, stream?.bitDepth));

  const outputRateParts = [
    runtime.outputSampleRateHz ? formatSampleRate(runtime.outputSampleRateHz) : null,
    stream?.channels ? formatChannels(stream.channels) : null,
  ].filter(Boolean);

  return {
    subtitle: qualitySubtitle(input),
    stages: [
      {
        id: 'track',
        title: t('pipeline.stageTrack'),
        rows: [
          { label: t('pipeline.rowSource'), value: sourceValue },
          { label: t('pipeline.rowFormat'), value: formatValue },
          { label: t('pipeline.rowBitDepth'), value: bitDepthValue },
          { label: t('pipeline.rowSampleRate'), value: sampleRateValue },
          { label: t('pipeline.rowBitrate'), value: bitrateValue },
          { label: t('pipeline.rowPcmRate'), value: pcmRateValue },
          { label: t('pipeline.rowChannels'), value: channelsValue },
        ],
      },
      {
        id: 'decoder',
        title: t('pipeline.stageDecoder'),
        rows: [
          { label: t('pipeline.rowDecoder'), value: decoderValue },
          { label: t('pipeline.rowOutput'), value: decoderOutValue },
        ],
      },
      {
        id: 'resampler',
        title: t('pipeline.stageResampler'),
        rows: [
          { label: t('pipeline.rowIoRate'), value: ioRateValue },
          { label: t('pipeline.rowType'), value: resamplerType },
          { label: t('pipeline.rowQuality'), value: resamplerQuality, accent: ratesMatch ? 'good' : undefined },
        ],
      },
      {
        id: 'dsp',
        title: t('pipeline.stageDsp'),
        rows: [
          { label: t('pipeline.rowFormat'), value: dspFormat },
          { label: t('pipeline.rowSampleRate'), value: runtime.outputSampleRateHz ? formatSampleRate(runtime.outputSampleRateHz) : '—' },
          { label: t('pipeline.rowLoudness'), value: loudnessValue },
          { label: t('pipeline.rowBlendFx'), value: blendValue },
          { label: t('pipeline.rowOutputGain'), value: gainValue },
          { label: t('pipeline.rowLatency'), value: latencyValue },
          { label: t('pipeline.rowOutputApi'), value: outputApi },
          { label: t('pipeline.rowBitExact'), value: bitExactVerdict(input), accent: bitExactGood ? 'good' : 'muted' },
        ],
      },
      {
        id: 'output',
        title: t('pipeline.stageOutput'),
        rows: [
          { label: t('pipeline.rowDevice'), value: ext?.deviceName || input.outputDeviceLabel || t('pipeline.systemDefault') },
          {
            label: t('pipeline.rowTransport'),
            value: ext
              ? t('pipeline.transportDirect', { os: caps.osName, backend: caps.backendLabel })
              : transportLabel(input.isDesktop, input.platform),
          },
          {
            label: t('pipeline.rowMixerOut'),
            value: ext
              ? t('pipeline.mixerBypassed', {
                  bits: ext.outputBitDepth,
                  rate: formatSampleRate(ext.outputSampleRateHz),
                })
              : outputRateParts.length > 0
                ? outputRateParts.join(' · ')
                : t('pipeline.systemDefault'),
            accent: ext ? 'good' : undefined,
          },
        ],
      },
    ],
  };
}

/** Smooth cosine stage glow matching Android's AudioPipelineDialog pulse activation. */
export function calculateStageActivation(
  nodeCenterY: number,
  firstCenterY: number,
  lastCenterY: number,
  progress: number,
  pulseAlpha: number,
): number {
  if (pulseAlpha <= 0 || lastCenterY <= firstCenterY) return 0;
  let headY = -1;
  let strength = 0;
  if (progress <= 0.85) {
    const s = progress / 0.85;
    headY = firstCenterY + (lastCenterY - firstCenterY) * s;
    strength = 1;
  } else if (progress <= 0.95) {
    headY = lastCenterY;
    strength = 1 - (progress - 0.85) / 0.1;
  }
  if (headY < 0 || strength <= 0) return 0;

  const interactionRadius = 24;
  const dist = Math.abs(nodeCenterY - headY);
  const p = Math.max(0, Math.min(1, 1 - dist / interactionRadius));
  const bell = 0.5 - 0.5 * Math.cos(p * Math.PI);
  return bell * pulseAlpha * strength;
}
