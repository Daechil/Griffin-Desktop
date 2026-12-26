import type { ComponentType } from 'react';
import { desktop } from '@/desktop';
import { useT } from '@/i18n';
import type { LyricLine } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { presentLyrics } from './presentLyrics';

interface ViewProps {
  ttml: string;
  lines?: LyricLine[];
  sourceLines?: LyricLine[];
  full: boolean;
  darkSurface?: boolean;
}

/**
 * The panel's lyrics view, given what presentLyrics leaves of a result: the
 * one place both the default and the translated view get their words from. A
 * line above says so when the times are doubtful.
 */
export function PresentedLyrics<P extends ViewProps>({
  view,
  result,
  picked,
  ...rest
}: Omit<P, 'ttml' | 'lines' | 'sourceLines'> & { view: ComponentType<P>; result: LyricsResult; picked: unknown }) {
  const t = useT();
  const View = view as ComponentType<ViewProps>;
  const shown = presentLyrics(result, !!picked);
  const props = rest as unknown as Omit<ViewProps, 'ttml' | 'lines' | 'sourceLines'>;
  // The room KaraokeNote leaves for the window's own buttons.
  const room = props.full ? '' : props.darkSurface ? ' mt-2 pt-1.5' : desktop?.windowControls && desktop.platform !== 'darwin' ? ' mt-11 pt-1.5' : ' pt-1.5';
  return (
    <>
      {result.timingSuspect && (
        <p className={`px-6 pb-1 type-[400_12px/16px] text-secondary${room}`} role="status" data-lyrics-timing-note="">
          {t(picked ? 'lyrics.timingSuspectPicked' : 'lyrics.timingSuspect')}
        </p>
      )}
      <View {...props} ttml={shown.ttml} lines={shown.lines} sourceLines={result.lines} />
    </>
  );
}
