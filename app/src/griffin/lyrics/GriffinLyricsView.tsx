import { useEffect, useMemo, useRef, type DetailedHTMLProps, type HTMLAttributes, type ReactNode } from 'react';
import { desktop } from '@/desktop';
import { LyricClock } from '@/lyrics/clock';
import { endMs, isGap, type LyricLine, type LyricWord } from '@/lyrics/model';
import { adjustedLyricsPositionMs, adjustedLyricsSeekTargetSec } from '@/lyrics/settings';
import { getAudio, getAudioOutputDelaySec, getPlayhead, isRemote, usePlayer } from '@/state/player';
import { useT } from '@/i18n';
import { observe } from '@/griffin/lyricsSync/MeasureStats';
import { useEffectiveOffset } from '@/griffin/lyricsSync/useEffectiveOffset';
import { furiganaSegments, type FuriganaSegment } from './furigana';
import type { GriffinLineOverlay, SubLineSize } from './types';

// Every lyrics panel loads this file, whichever view it draws, and only songs with one open are measured:
// The lyrics sync info need not have been on screen. Later, so that every module it leans on is there.
queueMicrotask(observe);

declare module 'react' {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      rb: DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement>;
    }
  }
}

export interface GriffinLyricsViewProps {
  lines: LyricLine[];
  /** The lines as they were looked up, where [lines] had their times taken off: they name the lyrics. */
  sourceLines?: LyricLine[];
  overlays: GriffinLineOverlay[];
  trackId?: string;
  full: boolean;
  paused?: boolean;
  noBlur?: boolean;
  isLightPanel: boolean;
  subLineSize: SubLineSize;
  statusMessage?: string | null;
  engineBadge?: string | null;
  loading?: boolean;
  onRetranslate?: () => void;
  /** Optional seek callback override (primarily for tests); defaults to `usePlayer.getState().seek`. */
  onSeek?: (sec: number) => void;
  /** Clears top window controls + hover provider picker in non-macOS side panels. */
  avoidWindowControls?: boolean;
  /** Video overlay dark glass mode raises the floating capsule, requiring extra bottom room. */
  darkSurface?: boolean;
}

interface WordSpanRef {
  el: HTMLElement;
  startMs: number;
  endMs: number;
}

interface TimedPiece {
  text: string;
  ruby: string | null;
  wordIndex: number | null;
}

/**
 * Aligns validated furigana segments against `line.words` character offsets `[start, end)`
 * so `<ruby><rb>...</rb><rt>...</rt></ruby>` keeps word-level timing highlight.
 */
function alignFuriganaWithWords(
  text: string,
  words: readonly LyricWord[],
  markup: string | null | undefined,
): TimedPiece[] {
  const segments: FuriganaSegment[] =
    (markup ? furiganaSegments(markup) : null) ?? [{ base: text, ruby: null }];

  if (words.length === 0) {
    return segments.map((seg) => ({ text: seg.base, ruby: seg.ruby, wordIndex: null }));
  }

  // Build character-offset ranges for each LyricWord inside `text`.
  const wordRanges: Array<{ index: number; start: number; end: number }> = [];
  let cursor = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const found = text.indexOf(w.text, cursor);
    const start = found >= 0 ? found : cursor;
    const end = start + w.text.length;
    wordRanges.push({ index: i, start, end });
    cursor = end;
  }

  const out: TimedPiece[] = [];
  let offset = 0;
  let rangePtr = 0;

  for (const seg of segments) {
    const segStart = offset;
    const segEnd = offset + seg.base.length;
    offset = segEnd;

    if (seg.ruby !== null) {
      // Find first overlapping word so the whole `<ruby>` unit receives its progress highlight.
      while (rangePtr < wordRanges.length && wordRanges[rangePtr]!.end <= segStart) rangePtr++;
      const overlapping = wordRanges[rangePtr];
      const wordIndex =
        overlapping && overlapping.start < segEnd && overlapping.end > segStart ? overlapping.index : null;
      out.push({ text: seg.base, ruby: seg.ruby, wordIndex });
    } else {
      // Split bare text along word boundaries so each word gets its own timed span.
      let pos = segStart;
      while (pos < segEnd) {
        while (rangePtr < wordRanges.length && wordRanges[rangePtr]!.end <= pos) rangePtr++;
        const r = wordRanges[rangePtr];
        if (!r || r.start >= segEnd) {
          out.push({ text: text.slice(pos, segEnd), ruby: null, wordIndex: null });
          pos = segEnd;
        } else if (pos < r.start) {
          out.push({ text: text.slice(pos, r.start), ruby: null, wordIndex: null });
          pos = r.start;
        } else {
          const sliceEnd = Math.min(segEnd, r.end);
          out.push({ text: text.slice(pos, sliceEnd), ruby: null, wordIndex: r.index });
          pos = sliceEnd;
        }
      }
    }
  }

  return out;
}

const SUBLINE_SIZE_CLASSES: Record<SubLineSize, string> = {
  0: 'text-[12px] leading-[1.35]',
  1: 'text-[14px] leading-[1.4]',
  2: 'text-[16px] leading-[1.45]',
};

const READING_SIZE_CLASSES: Record<SubLineSize, string> = {
  0: 'text-[11px] leading-[1.3]',
  1: 'text-[12.5px] leading-[1.35]',
  2: 'text-[14.5px] leading-[1.4]',
};

/** Top/bottom edge fade mask for full-screen lyrics, matching AmLyricsHost's smooth scroll edges. */
const FULL_LYRICS_FADE_MASK_CLASS =
  '[mask-image:linear-gradient(180deg,transparent_0px,#000_48px,#000_calc(100%-88px),transparent_100%)] [-webkit-mask-image:linear-gradient(180deg,transparent_0px,#000_48px,#000_calc(100%-88px),transparent_100%)]';

/** How far ahead of a line the list starts moving to it, bounded as on the phone (PlayerLyrics.kt's scrollLead). */
const SCROLL_LEAD_MIN_MS = 350;
const SCROLL_LEAD_MAX_MS = 500;

/**
 * Option B Hybrid React lyrics renderer:
 * Reuses upstream `LyricsResult.lines` + `LyricClock` + `offsetMs` with an
 * imperative rAF loop writing `data-active` & `--p` CSS variables directly onto
 * DOM refs (60fps, zero per-frame React re-renders).
 */
export function GriffinLyricsView({
  lines,
  sourceLines = lines,
  overlays,
  trackId,
  full,
  paused = false,
  noBlur = false,
  isLightPanel,
  subLineSize,
  statusMessage,
  engineBadge,
  loading = false,
  onRetranslate,
  onSeek,
  avoidWindowControls,
  darkSurface = false,
}: GriffinLyricsViewProps) {
  const t = useT();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<Array<HTMLDivElement | null>>([]);
  const wordRefs = useRef<Map<number, WordSpanRef[]>>(new Map());
  const scrolledLineRef = useRef<number>(-1);
  const manualScrollUntilRef = useRef<number>(0);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const deck = usePlayer((s) => s.deck);
  const status = usePlayer((s) => s.status);
  const mixing = usePlayer((s) => s.mixing);
  const liveVideoId = usePlayer((s) => s.nowPlaying?.videoId);
  const { offsetMs, offsetRef, offsetEpochRef } = useEffectiveOffset(trackId ?? liveVideoId ?? '', sourceLines);
  /** Draws the words again where they stand; null while frames do that. */
  const redrawHeldRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, []);

  // Precompute line end boundaries for fast active-line lookup inside rAF.
  const lineBounds = useMemo(() => {
    if (!lines.some((l) => l.timeMs > 0 || l.words.length)) return []; // GRIFFIN: words without times have no current line
    return lines.map((l, i) => {
      const next = lines[i + 1];
      const computedEnd = l.words.length > 0 || l.sungUntilMs !== null ? endMs(l) : (next?.timeMs ?? l.timeMs + 5_000);
      // The run-up is the silence before this line, within the two bounds.
      const silence = i > 0 ? l.timeMs - endMs(lines[i - 1]!) : 0;
      const scrollAtMs = l.timeMs - Math.min(SCROLL_LEAD_MAX_MS, Math.max(SCROLL_LEAD_MIN_MS, silence));
      return { startMs: l.timeMs, endMs: Math.max(l.timeMs, computedEnd), gap: isGap(l), scrollAtMs };
    });
  }, [lines]);

  // Imperative 60fps clock & DOM variable updater (no React setState per frame).
  useEffect(() => {
    const applyTime = (ms: number) => {
      let activeIdx = -1;
      for (let i = 0; i < lineBounds.length; i++) {
        const b = lineBounds[i]!;
        if (ms >= b.startMs) activeIdx = i;
        else break;
      }

      // The list sets off for the next line before it is sung, so it has arrived when the line lights.
      const next = lineBounds[activeIdx + 1];
      const scrollIdx = next && ms >= next.scrollAtMs ? activeIdx + 1 : activeIdx;
      const prevScrolled = scrolledLineRef.current;
      scrolledLineRef.current = scrollIdx;

      for (let i = 0; i < lineRefs.current.length; i++) {
        const el = lineRefs.current[i];
        if (!el) continue;
        const isActive = i === activeIdx;
        const isPast = activeIdx >= 0 && i < activeIdx;
        const dist = activeIdx >= 0 ? Math.abs(i - activeIdx) : 99;
        el.toggleAttribute('data-active', isActive);
        el.toggleAttribute('data-past', isPast);
        el.dataset.dist = String(Math.min(dist, 4));

        const spans = wordRefs.current.get(i);
        if (spans) {
          for (const span of spans) {
            let p = 0;
            if (ms >= span.endMs) p = 1;
            else if (ms > span.startMs && span.endMs > span.startMs) {
              p = (ms - span.startMs) / (span.endMs - span.startMs);
            }
            span.el.style.setProperty('--p', p.toFixed(3));
            span.el.toggleAttribute('data-sung', p >= 0.999);
            span.el.toggleAttribute('data-singing', p > 0 && p < 0.999);
          }
        }
      }

      if (scrollIdx !== prevScrolled && scrollIdx >= 0 && performance.now() >= manualScrollUntilRef.current) {
        const targetEl = lineRefs.current[scrollIdx];
        if (targetEl && typeof targetEl.scrollIntoView === 'function') {
          // Menu.tsx closes on a scroll outside it, but not on one that carries this mark.
          scrollerRef.current?.setAttribute('data-auto-scroll', '');
          try {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch {
            // happy-dom scrollIntoView may not accept options
          }
        }
      }
    };

    const currentAudibleMs = () => {
      const audio = getAudio();
      const rawSec = Math.max(0, (getPlayhead()?.sec ?? audio?.currentTime ?? 0) - getAudioOutputDelaySec());
      return adjustedLyricsPositionMs(Math.trunc(rawSec * 1000), offsetRef.current);
    };

    if (paused) {
      const redraw = () => applyTime(currentAudibleMs());
      redraw();
      redrawHeldRef.current = redraw;
      return () => {
        redrawHeldRef.current = null;
      };
    }

    const audio = getAudio();
    const clock = new LyricClock(currentAudibleMs());
    let discontinuity = 0;
    let lastSec = (getPlayhead()?.sec ?? audio?.currentTime ?? 0);
    let frame = 0;

    const tick = () => {
      const now = performance.now();
      const sec = Math.max(0, (getPlayhead()?.sec ?? audio?.currentTime ?? 0) - (isRemote() ? 0 : getAudioOutputDelaySec()));
      if (sec < lastSec - 0.15 || sec > lastSec + 1.2) discontinuity++;
      lastSec = sec;
      const ms = clock.frame(
        now,
        adjustedLyricsPositionMs(Math.trunc(sec * 1000), offsetRef.current),
        now,
        discontinuity + offsetEpochRef.current,
      );
      applyTime(ms);
      frame = requestAnimationFrame(tick);
    };

    const hold = () => {
      cancelAnimationFrame(frame);
      const ms = currentAudibleMs();
      clock.hold(ms, performance.now());
      applyTime(ms);
      redrawHeldRef.current = hold;
    };

    const resume = () => {
      redrawHeldRef.current = null;
      cancelAnimationFrame(frame);
      clock.restart();
      frame = requestAnimationFrame(tick);
    };

    if (!audio) {
      const redraw = () => applyTime(currentAudibleMs());
      redraw();
      if (isRemote()) frame = requestAnimationFrame(tick);
      else redrawHeldRef.current = redraw; // a song restored paused, before anything is loaded
      return () => {
        redrawHeldRef.current = null;
        cancelAnimationFrame(frame);
      };
    }

    const onSeeking = () => {
      discontinuity++;
      if (getPlayhead()?.paused ?? audio.paused) hold();
    };
    audio.addEventListener('seeking', onSeeking);
    audio.addEventListener('seeked', onSeeking);
    audio.addEventListener('pause', hold);
    audio.addEventListener('play', resume);

    if (!mixing && (getPlayhead()?.paused ?? audio.paused)) hold();
    else resume();

    return () => {
      redrawHeldRef.current = null;
      cancelAnimationFrame(frame);
      audio.removeEventListener('seeking', onSeeking);
      audio.removeEventListener('seeked', onSeeking);
      audio.removeEventListener('pause', hold);
      audio.removeEventListener('play', resume);
    };
  }, [lineBounds, deck, trackId, mixing, paused, status]);

  // No frame comes to show a new value while the song is held.
  useEffect(() => redrawHeldRef.current?.(), [offsetMs]);

  const handleSeek = (timeMs: number) => {
    const targetSec = adjustedLyricsSeekTargetSec(timeMs, offsetRef.current);
    if (onSeek) onSeek(targetSec);
    else usePlayer.getState().seek(targetSec);
  };

  const startLongPress = () => {
    if (!onRetranslate) return;
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      onRetranslate();
    }, 550);
  };

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const registerWordRef = (lineIndex: number, word: LyricWord) => (el: HTMLElement | null) => {
    if (!el) return;
    const list = wordRefs.current.get(lineIndex) ?? [];
    list.push({ el, startMs: word.startMs, endMs: word.endMs });
    wordRefs.current.set(lineIndex, list);
  };

  /** From here on a scroll is the listener's own, until the list next moves by itself. */
  const takeScroll = () => scrollerRef.current?.removeAttribute('data-auto-scroll');

  // Clear word ref buckets before each React render so refs stay clean.
  wordRefs.current.clear();

  const renderRichText = (
    text: string,
    words: readonly LyricWord[],
    markup: string | null | undefined,
    lineIndex: number,
  ): ReactNode => {
    const pieces = alignFuriganaWithWords(text, words, markup);
    return pieces.map((piece, pIdx) => {
      const word = piece.wordIndex !== null ? words[piece.wordIndex] : undefined;
      if (piece.ruby !== null) {
        return (
          <ruby
            key={pIdx}
            ref={word ? registerWordRef(lineIndex, word) : undefined}
            className="griffin-ruby inline-ruby mx-[0.02em]"
          >
            <rb className="griffin-word">{piece.text}</rb>
            <rt className="select-none text-[0.46em] font-medium opacity-80">{piece.ruby}</rt>
          </ruby>
        );
      }
      if (word) {
        return (
          <span
            key={pIdx}
            ref={registerWordRef(lineIndex, word)}
            className="griffin-word transition-opacity duration-150"
          >
            {piece.text}
          </span>
        );
      }
      return <span key={pIdx}>{piece.text}</span>;
    });
  };

  const mainTextClass = full
    ? 'text-[var(--bitchord-lyric-size,34px)] leading-[1.28] font-bold tracking-[-0.015em]'
    : 'text-[22px] leading-[1.32] font-bold tracking-[-0.01em]';

  const surfaceTone = isLightPanel
    ? 'text-[#222225]'
    : 'text-white';

  const subTone = isLightPanel
    ? 'text-[#55555a]'
    : 'text-white/70';

  const readingTone = isLightPanel
    ? 'text-[#6e6e73]'
    : 'text-white/55';

  const hasWindowControlsClearance =
    !full && (avoidWindowControls ?? Boolean(desktop?.windowControls && desktop.platform !== 'darwin'));
  const topPaddingClass = hasWindowControlsClearance ? 'pt-24' : 'pt-14';
  const bottomPaddingClass = darkSurface ? 'pb-32' : 'pb-24';

  return (
    <div
      ref={scrollerRef}
      data-griffin-lyrics-view=""
      data-light={isLightPanel ? '' : undefined}
      data-full={full ? '' : undefined}
      data-no-blur={noBlur ? '' : undefined}
      className={`griffin-lyrics-view relative flex min-h-0 flex-1 flex-col overflow-y-auto px-5 ${topPaddingClass} ${bottomPaddingClass} ${surfaceTone}${full ? ` ${FULL_LYRICS_FADE_MASK_CLASS}` : ''}${lineBounds.length ? '' : ' [&_[data-line-index]]:opacity-100'}`}
      style={{ fontFamily: "'BitChord SF Pro Display', 'Pretendard', 'DM Sans', system-ui, sans-serif" }}
      onWheel={() => {
        takeScroll();
        manualScrollUntilRef.current = performance.now() + 4_000;
      }}
      onTouchMove={takeScroll}
      onPointerDown={takeScroll}
      onKeyDown={takeScroll}
    >
      {(statusMessage || engineBadge || loading) && (
        <div
          className={`mb-4 flex items-center justify-between gap-2 rounded-[10px] px-3 py-1.5 text-[12px] ${
            isLightPanel ? 'bg-black/[0.05] text-[#55555a]' : 'bg-white/[0.08] text-white/75'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            {engineBadge && !loading && (
              <span
                data-griffin-engine-badge=""
                className={`flex-none rounded-pill px-2 py-0.5 text-[11px] font-semibold ${
                  isLightPanel ? 'bg-black/[0.08] text-[#222225]' : 'bg-white/[0.14] text-white'
                }`}
              >
                {engineBadge}
              </span>
            )}
            {(loading || statusMessage) && (
              <span className="truncate">{loading ? t('aiLyrics.updating') : statusMessage}</span>
            )}
          </div>
          {onRetranslate && !loading && (
            <button
              type="button"
              className="flex-none font-semibold text-key hover:underline"
              onClick={onRetranslate}
            >
              {t('aiLyrics.retranslate')}
            </button>
          )}
        </div>
      )}

      <div className="flex flex-col gap-5">
        {lines.map((lyricLine, index) => {
          if (isGap(lyricLine)) {
            return (
              <div
                key={`gap-${index}`}
                ref={(el) => {
                  lineRefs.current[index] = el;
                }}
                className="flex h-6 items-center gap-1.5 opacity-40"
                aria-hidden="true"
              >
                <span className="size-1.5 rounded-full bg-current" />
                <span className="size-1.5 rounded-full bg-current" />
                <span className="size-1.5 rounded-full bg-current" />
              </div>
            );
          }

          const ov = overlays[index];
          const alignClass = lyricLine.alignment === 'end' ? 'items-end text-right' : 'items-start text-left';
          const showTranslation =
            Boolean(ov?.translation) && ov!.translation!.trim() !== lyricLine.text.trim();
          const showReading = Boolean(ov?.reading) && ov!.reading!.trim() !== lyricLine.text.trim();

          const bg = lyricLine.background;
          const showBgTranslation =
            Boolean(bg && ov?.backgroundTranslation) &&
            ov!.backgroundTranslation!.trim() !== bg!.text.trim();
          const showBgReading =
            Boolean(bg && ov?.backgroundReading) && ov!.backgroundReading!.trim() !== bg!.text.trim();

          return (
            <div
              key={`${lyricLine.timeMs}-${index}`}
              ref={(el) => {
                lineRefs.current[index] = el;
              }}
              role="button"
              tabIndex={0}
              data-line-index={index}
              className={`group/line flex cursor-pointer flex-col gap-1 rounded-[12px] px-2.5 py-1.5 transition-[opacity,transform,background-color] duration-200 ${alignClass} ${
                isLightPanel
                  ? 'opacity-45 hover:bg-black/[0.04] data-active:opacity-100'
                  : 'opacity-45 hover:bg-white/[0.06] data-active:opacity-100'
              }`}
              onClick={() => handleSeek(lyricLine.timeMs)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleSeek(lyricLine.timeMs);
                }
              }}
              onPointerDown={startLongPress}
              onPointerUp={cancelLongPress}
              onPointerLeave={cancelLongPress}
              onPointerCancel={cancelLongPress}
              onContextMenu={(e) => {
                if (!onRetranslate) return;
                e.preventDefault();
                onRetranslate();
              }}
            >
              <div className={mainTextClass}>
                {renderRichText(lyricLine.text, lyricLine.words, ov?.furigana, index)}
              </div>

              {showReading && (
                <div
                  data-griffin-reading=""
                  className={`font-medium ${READING_SIZE_CLASSES[subLineSize]} ${readingTone}`}
                >
                  {ov!.reading}
                </div>
              )}

              {showTranslation && (
                <div
                  data-griffin-translation=""
                  className={`font-medium ${SUBLINE_SIZE_CLASSES[subLineSize]} ${subTone}`}
                >
                  {ov!.translation}
                </div>
              )}

              {bg && (
                <div
                  data-griffin-backing=""
                  className={`mt-1 flex flex-col gap-0.5 text-[0.76em] opacity-80 ${alignClass}`}
                >
                  <div className="font-semibold">
                    {renderRichText(bg.text, bg.words, ov?.backgroundFurigana, index)}
                  </div>
                  {showBgReading && (
                    <div
                      data-griffin-backing-reading=""
                      className={`font-medium ${READING_SIZE_CLASSES[subLineSize]} ${readingTone}`}
                    >
                      {ov!.backgroundReading}
                    </div>
                  )}
                  {showBgTranslation && (
                    <div
                      data-griffin-backing-translation=""
                      className={`font-medium ${SUBLINE_SIZE_CLASSES[subLineSize]} ${subTone}`}
                    >
                      {ov!.backgroundTranslation}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
