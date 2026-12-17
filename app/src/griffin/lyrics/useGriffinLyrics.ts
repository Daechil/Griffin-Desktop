import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { desktop } from '@/desktop';
import type { LyricLine } from '@/lyrics/model';
import { checkedFurigana, furiganaWanted } from './furigana';
import {
  canonicalLanguage,
  flattenLyrics,
  googleRomanizeLyrics,
  googleTranslateLyrics,
  keepOwnLines,
  sameLanguage,
} from './googleTranslate';
import { looksAlreadyIn } from './lyricsScript';
import { resolveTargetLanguage, useGriffinTranslationSettings } from './translationSettings';
import type {
  ClaudeFailure,
  GriffinLineOverlay,
  GriffinLyricsState,
  LyricSlotInput,
  TranslationEngine,
} from './types';

export interface UseGriffinLyricsInput {
  trackId: string;
  title: string;
  artist: string;
  album?: string | null;
  lines: LyricLine[];
}

function failureLabel(failure: ClaudeFailure | null): string {
  switch (failure) {
    case 'BUDGET':
      return 'Monthly Claude budget reached — using Google Translate';
    case 'KEY_REJECTED':
      return 'Claude API key rejected — using Google Translate';
    case 'NO_CREDIT':
      return 'Claude credit balance empty — using Google Translate';
    case 'COOLDOWN':
    case 'RATE_LIMIT':
    case 'OVERLOADED':
      return 'Claude temporarily busy — using Google Translate';
    case 'MODEL_GONE':
      return 'Claude model retired — update Griffin; using Google Translate';
    case 'REFUSAL':
      return 'Claude declined this song — using Google Translate';
    case 'TIMEOUT':
    case 'NETWORK':
      return 'Claude unreachable — using Google Translate';
    default:
      return 'Claude unavailable — using Google Translate';
  }
}

function applySlotTexts(
  lineCount: number,
  slots: readonly LyricSlotInput[],
  texts: readonly string[],
  field: 'translation' | 'reading' | 'furigana',
  base: GriffinLineOverlay[],
): GriffinLineOverlay[] {
  const next: GriffinLineOverlay[] = Array.from({ length: lineCount }, (_, i) => ({ ...(base[i] ?? {}) }));
  slots.forEach((slot, idx) => {
    const val = texts[idx];
    if (val === undefined) return;
    const item = next[slot.lineIndex];
    if (!item) return;
    const formatted = !slot.background && slot.sectionHeader ? `[${val}]` : val;
    if (field === 'translation') {
      if (slot.background) item.backgroundTranslation = formatted;
      else item.translation = formatted;
    } else if (field === 'reading') {
      if (slot.background) item.backgroundReading = formatted;
      else item.reading = formatted;
    } else {
      if (slot.background) item.backgroundFurigana = val;
      else item.furigana = val;
    }
  });
  return next;
}

/**
 * Orchestrates Griffin AI lyrics overlays (translation with Claude -> Google fallback,
 * free/Claude pronunciation reading, Japanese kanji furigana, and song background prefetch).
 */
export function useGriffinLyrics({
  trackId,
  title,
  artist,
  album,
  lines,
}: UseGriffinLyricsInput): GriffinLyricsState {
  const settings = useGriffinTranslationSettings();
  const targetLanguage = resolveTargetLanguage(settings.translationLanguage);
  const furiganaScript = settings.furiganaHangul ? 'hangul' : 'hiragana';

  const [translationOn, setTranslationOn] = useState(false);
  const [readingOn, setReadingOn] = useState(false);
  const [furiganaOn, setFuriganaOn] = useState(false);
  const [forceClaudeReading, setForceClaudeReading] = useState(false);
  const [freshNonce, setFreshNonce] = useState(0);

  const [translating, setTranslating] = useState(false);
  const [readingLoading, setReadingLoading] = useState(false);
  const [furiganaLoading, setFuriganaLoading] = useState(false);

  const [translationEngine, setTranslationEngine] = useState<TranslationEngine | null>(null);
  const [readingEngine, setReadingEngine] = useState<'claude' | 'hangul' | 'romaji' | null>(null);
  const [sourceLanguage, setSourceLanguage] = useState<string | null>(null);
  const [isSameLanguage, setIsSameLanguage] = useState(false);
  const [claudeFellBack, setClaudeFellBack] = useState(false);
  const [claudeFailure, setClaudeFailure] = useState<ClaudeFailure | null>(null);
  const [sonnetStandIn, setSonnetStandIn] = useState(false);

  const [translationMap, setTranslationMap] = useState<{ slots: LyricSlotInput[]; texts: string[] } | null>(null);
  const [readingMap, setReadingMap] = useState<{ slots: LyricSlotInput[]; texts: string[] } | null>(null);
  const [furiganaMap, setFuriganaMap] = useState<{ slots: LyricSlotInput[]; texts: Array<string | null> } | null>(null);

  const slots = useMemo(() => flattenLyrics(lines), [lines]);
  const lineTexts = useMemo(() => lines.map((l) => l.text), [lines]);
  const furiganaAvailable = useMemo(
    () => Boolean(desktop?.griffinClaude) && furiganaWanted(lineTexts),
    [lineTexts],
  );

  // Track-change reset & optional auto-translate
  const prevTrackKeyRef = useRef<string>('');
  const trackKey = `${trackId}\u0000${lines.length}\u0000${lines[0]?.text ?? ''}`;

  useEffect(() => {
    if (prevTrackKeyRef.current === trackKey) return;
    prevTrackKeyRef.current = trackKey;
    setTranslationMap(null);
    setReadingMap(null);
    setFuriganaMap(null);
    setTranslationEngine(null);
    setReadingEngine(null);
    setSourceLanguage(null);
    setIsSameLanguage(false);
    setClaudeFellBack(false);
    setClaudeFailure(null);
    setSonnetStandIn(false);
    setForceClaudeReading(false);
    setFreshNonce(0);

    if (settings.autoTranslate && lines.length > 0 && !looksAlreadyIn(lineTexts, targetLanguage)) {
      setTranslationOn(true);
    } else if (!settings.autoTranslate) {
      setTranslationOn(false);
    }
    setReadingOn(false);
    setFuriganaOn(false);
  }, [trackKey, settings.autoTranslate, lines.length, lineTexts, targetLanguage]);

  // Translation effect (Claude IPC -> automatic Google Translate fallback)
  useEffect(() => {
    if (!translationOn || !trackId || slots.length === 0) {
      setTranslating(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const isFresh = freshNonce > 0;

    setTranslating(true);
    setIsSameLanguage(false);
    setClaudeFellBack(false);
    setClaudeFailure(null);
    setSonnetStandIn(false);

    void (async () => {
      let fellBack = false;
      let failure: ClaudeFailure | null = null;
      const claudeApi = desktop?.griffinClaude;

      if (settings.claudeEnabled && claudeApi) {
        try {
          const status = await claudeApi.getStatus();
          if (cancelled) return;
          if (status.hasKey) {
            const res = await claudeApi.translate({
              trackId,
              song: { trackId, title, artist, album },
              slots,
              targetLanguage,
              model: settings.claudeModel,
              speech: settings.translationSpeech,
              mode: settings.translationMode,
              sonnetStandIn: settings.sonnetStandIn,
              listenerInstructions: settings.listenerInstructions,
              songBackground: settings.songBackground,
              widenWhenMissing: settings.widenWhenMissing,
              fresh: isFresh,
            });
            if (cancelled) return;
            if (res.ok && res.texts && res.texts.length === slots.length) {
              const src = res.sourceLanguage ?? 'und';
              setSourceLanguage(src);
              if (sameLanguage(src, targetLanguage)) {
                setIsSameLanguage(true);
                setTranslationMap(null);
              } else {
                const keptOwn = keepOwnLines(slots, res.texts, targetLanguage);
                setTranslationMap({ slots, texts: keptOwn });
                setTranslationEngine('claude');
                setSonnetStandIn(Boolean(res.sonnetStandIn));
              }
              setTranslating(false);
              return;
            }
            fellBack = true;
            failure = res.failure ?? 'ERROR';
          }
        } catch {
          if (cancelled) return;
          fellBack = true;
          failure = 'ERROR';
        }
      }

      // Automatic Google Translate fallback (or primary when Claude is disabled / has no key)
      const gRes = await googleTranslateLyrics(trackId, lines, targetLanguage, {
        fresh: isFresh,
        signal: controller.signal,
      });
      if (cancelled) return;
      setClaudeFellBack(fellBack);
      setClaudeFailure(failure);

      if (gRes.kind === 'same_language') {
        setSourceLanguage(gRes.language);
        setIsSameLanguage(true);
        setTranslationMap(null);
      } else if (gRes.kind === 'translated') {
        setSourceLanguage(gRes.sourceLanguage);
        setTranslationMap({ slots: gRes.slots, texts: gRes.texts });
        setTranslationEngine('google');
      } else {
        setTranslationMap(null);
        setTranslationEngine(null);
      }
      setTranslating(false);
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    translationOn,
    trackId,
    title,
    artist,
    album,
    lines,
    slots,
    targetLanguage,
    settings.claudeEnabled,
    settings.claudeModel,
    settings.translationSpeech,
    settings.translationMode,
    settings.sonnetStandIn,
    settings.listenerInstructions,
    settings.songBackground,
    settings.widenWhenMissing,
    freshNonce,
  ]);

  // Pronunciation / Reading effect (free HangulReading, Claude reading, or Romaji)
  useEffect(() => {
    if (!readingOn || !trackId || slots.length === 0) {
      setReadingLoading(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setReadingLoading(true);

    void (async () => {
      const claudeApi = desktop?.griffinClaude;
      const wantClaude = (settings.pronunciationMode === 'claude' || forceClaudeReading) && settings.claudeEnabled && claudeApi;

      if (wantClaude) {
        try {
          const status = await claudeApi.getStatus();
          if (cancelled) return;
          if (status.hasKey) {
            const res = await claudeApi.reading({
              trackId,
              song: { trackId, title, artist, album },
              slots,
              targetLanguage,
              model: settings.claudeModel,
              sonnetStandIn: settings.sonnetStandIn,
              listenerInstructions: settings.listenerInstructions,
              fresh: forceClaudeReading,
            });
            if (cancelled) return;
            if (res.ok && res.texts && res.texts.length === slots.length) {
              setReadingMap({ slots, texts: res.texts });
              setReadingEngine('claude');
              setReadingLoading(false);
              return;
            }
          }
        } catch {
          if (cancelled) return;
        }
      }

      const toHangul = settings.pronunciationMode !== 'romaji' && canonicalLanguage(targetLanguage) === 'ko';
      const gRes = await googleRomanizeLyrics(trackId, lines, targetLanguage, {
        toHangul,
        signal: controller.signal,
      });
      if (cancelled) return;
      if (gRes.kind === 'romanized') {
        setReadingMap({ slots: gRes.slots, texts: gRes.texts });
        setReadingEngine(gRes.usedHangul ? 'hangul' : 'romaji');
      } else {
        setReadingMap(null);
        setReadingEngine(null);
      }
      setReadingLoading(false);
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    readingOn,
    forceClaudeReading,
    trackId,
    title,
    artist,
    album,
    lines,
    slots,
    targetLanguage,
    settings.pronunciationMode,
    settings.claudeEnabled,
    settings.claudeModel,
    settings.sonnetStandIn,
    settings.listenerInstructions,
  ]);

  // Furigana effect (Japanese kanji lines only, via Claude IPC)
  useEffect(() => {
    if (!furiganaOn || !trackId || slots.length === 0 || !furiganaAvailable) {
      setFuriganaLoading(false);
      return;
    }

    const claudeApi = desktop?.griffinClaude;
    if (!claudeApi) {
      setFuriganaLoading(false);
      return;
    }

    let cancelled = false;
    setFuriganaLoading(true);

    void (async () => {
      try {
        const res = await claudeApi.furigana({
          trackId,
          song: { trackId, title, artist, album },
          slots,
          script: furiganaScript,
          model: settings.claudeModel,
          sonnetStandIn: settings.sonnetStandIn,
        });
        if (cancelled) return;
        if (res.ok && res.texts && res.texts.length === slots.length) {
          const verified = res.texts.map((text, idx) =>
            checkedFurigana(slots[idx]!.text, text, furiganaScript),
          );
          setFuriganaMap({ slots, texts: verified });
        } else {
          setFuriganaMap(null);
        }
      } catch {
        if (!cancelled) setFuriganaMap(null);
      } finally {
        if (!cancelled) setFuriganaLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    furiganaOn,
    furiganaAvailable,
    trackId,
    title,
    artist,
    album,
    slots,
    furiganaScript,
    settings.claudeModel,
    settings.sonnetStandIn,
  ]);

  // Build unified per-line overlay array aligned 1:1 with `lines`
  const overlays = useMemo<GriffinLineOverlay[]>(() => {
    let acc: GriffinLineOverlay[] = Array.from({ length: lines.length }, () => ({}));
    if (translationOn && translationMap) {
      acc = applySlotTexts(lines.length, translationMap.slots, translationMap.texts, 'translation', acc);
    }
    if (readingOn && readingMap) {
      acc = applySlotTexts(lines.length, readingMap.slots, readingMap.texts, 'reading', acc);
    }
    if (furiganaOn && furiganaMap) {
      const strs = furiganaMap.texts.map((v) => v ?? '');
      acc = applySlotTexts(lines.length, furiganaMap.slots, strs, 'furigana', acc).map((ov) => ({
        ...ov,
        furigana: ov.furigana || null,
        backgroundFurigana: ov.backgroundFurigana || null,
      }));
    }
    return acc;
  }, [lines.length, translationOn, translationMap, readingOn, readingMap, furiganaOn, furiganaMap]);

  const statusMessage = useMemo(() => {
    if (translationOn && isSameLanguage) return 'Lyrics are already in the target language';
    if (translationOn && claudeFellBack) return failureLabel(claudeFailure);
    if (translationOn && sonnetStandIn) return 'Translated with Claude Sonnet (stand-in)';
    return null;
  }, [translationOn, isSameLanguage, claudeFellBack, claudeFailure, sonnetStandIn]);

  const toggleTranslation = useCallback(() => {
    setTranslationOn((prev) => !prev);
  }, []);

  const retranslateFresh = useCallback(() => {
    setTranslationOn(true);
    setFreshNonce((n) => n + 1);
  }, []);

  const toggleReading = useCallback(() => {
    setForceClaudeReading(false);
    setReadingOn((prev) => !prev);
  }, []);

  const requestClaudeReadingOnce = useCallback(() => {
    setForceClaudeReading(true);
    setReadingOn(true);
  }, []);

  const toggleFurigana = useCallback(() => {
    if (!furiganaAvailable) return;
    setFuriganaOn((prev) => !prev);
  }, [furiganaAvailable]);

  return {
    translationOn,
    readingOn,
    furiganaOn,
    translating,
    readingLoading,
    furiganaLoading,
    translationEngine,
    readingEngine,
    sourceLanguage,
    sameLanguage: isSameLanguage,
    claudeFellBack,
    claudeFailure,
    sonnetStandIn,
    furiganaAvailable,
    overlays,
    statusMessage,
    toggleTranslation,
    retranslateFresh,
    toggleReading,
    requestClaudeReadingOnce,
    toggleFurigana,
    lines,
  };
}
