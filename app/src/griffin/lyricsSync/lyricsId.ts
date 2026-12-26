import { sha256HexSync } from '@/griffin/lyrics/songBackgroundClean';
import type { LyricLine } from '@/lyrics/model';

/**
 * Names a set of lyrics by when its lines are sung and nothing else: the first
 * 16 hex digits of SHA-256 over every sung line's start, in hundredths of a
 * second, joined with ",". Gaps and blank lines are left out because parsers
 * place them differently; the words never go in. Give it the lines as looked
 * up, before anything reshapes them for display. Null without times.
 */
export function lyricsIdOf(lines: readonly LyricLine[]): string | null {
  const sung = lines.filter((l) => l.text.trim() !== '');
  if (!sung.some((l) => l.timeMs > 0 || l.words.length > 0)) return null;
  return sha256HexSync(sung.map((l) => Math.floor(l.timeMs / 10 + 0.5)).join(',')).slice(0, 16);
}
