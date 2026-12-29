import { isDolbyAtmos, isLossless } from '@/addons/format';
import type { StreamStats } from '@/playback/youtube/engine';
// GRIFFIN: i18n
import type { I18nKey } from '@/i18n';

/** Past CD quality, the line Tidal, Qobuz and Apple Music draw (NerdStats.Snapshot.isHiRes). */
const HI_RES_BITS = 16;
const HI_RES_RATE_HZ = 48_000;
/** Lossy, but the good end of it: a 320 kbps tier rather than YouTube's Opus (HI_QUALITY_KBPS). */
const HI_QUALITY_KBPS = 256;

export type Quality = 'upgrading' | 'dolby' | 'hi-res' | 'lossless' | 'high' | null;

/** What the stream playing is, read off what's decoded, in the phone's badge's terms (LosslessOrStats). */
export function qualityOf(stream: Pick<StreamStats, 'codec' | 'bitDepth' | 'sampleRateHz' | 'bitrateKbps'> | null, upgrading: boolean): Quality {
  const codec = stream?.codec?.toLowerCase().replace(/[\s_]+/g, '-') ?? null;
  const dolby = !!codec && (isDolbyAtmos({ codec, kbps: null, sampleRateHz: null, bitDepth: null }) || codec.includes('dolby'));
  if (dolby) return 'dolby';
  const lossless = !!codec && isLossless({ codec, kbps: null, sampleRateHz: null, bitDepth: null }) === true;
  if (upgrading && !lossless) return 'upgrading';
  if (lossless) return (stream!.bitDepth ?? 0) > HI_RES_BITS || (stream!.sampleRateHz ?? 0) > HI_RES_RATE_HZ ? 'hi-res' : 'lossless';
  if ((stream?.bitrateKbps ?? 0) >= HI_QUALITY_KBPS) return 'high';
  return null;
}

const QUALITY_LABELS = {
  dolby: 'quality.dolby',
  'hi-res': 'quality.hiRes',
  lossless: 'quality.lossless',
} as const satisfies Partial<Record<NonNullable<Quality>, I18nKey>>;

/**
 * GRIFFIN: upstream BitChord-PC 7a6128dc: the badge's name for a stream, filtered the way the phone's
 * badge is: only a measured Lossless, Hi-Res Lossless or Dolby Atmos has one. It comes from the tier
 * alone, never the codec's name, so lossy streams of any bitrate have none (the audio pipeline names them).
 */
export function qualityLabel(tier: Quality): I18nKey | null {
  return tier !== null && tier in QUALITY_LABELS ? QUALITY_LABELS[tier as keyof typeof QUALITY_LABELS] : null;
}

