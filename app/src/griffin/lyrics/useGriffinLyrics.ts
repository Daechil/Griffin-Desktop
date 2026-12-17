import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { desktop } from '@/desktop';
import { t, useLocale, useT } from '@/i18n';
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
  /** Suppresses new AI/network requests while holding previous lyrics during a track transition. */
  suppressRequests?: boolean;
}

/** Deterministic full-content fingerprint so edited/switched lyric editions never reuse stale overlays. */
function hashLyricsContent(trackId: string, lines: readonly LyricLine[], slots: readonly LyricSlotInput[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
  };
  feed(trackId);
  feed('\u0000');
  feed(String(lines.length));
  for (const slot of slots) {
    feed('\u0001');
    feed(String(slot.lineIndex));
    feed(slot.background ? 'b' : slot.sectionHeader ? 's' : 'l');
    feed(slot.text);
  }
  return `${trackId}:${lines.length}:${slots.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function failureLabel(failure: ClaudeFailure | null): string {
  switch (failure) {
    case 'BUDGET':
      return t('aiLyrics.failBudget');
    case 'KEY_REJECTED':
      return t('aiLyrics.failKeyRejected');
    case 'NO_CREDIT':
      return t('aiLyrics.failNoCredit');
    case 'COOLDOWN':
    case 'RATE_LIMIT':
    case 'OVERLOADED':
      return t('aiLyrics.failBusy');
    case 'MODEL_GONE':
      return t('aiLyrics.failModelGone');
    case 'REFUSAL':
      return t('aiLyrics.failRefusal');
    case 'TIMEOUT':
    case 'NETWORK':
      return t('aiLyrics.failNetwork');
    default:
      return t('aiLyrics.failGeneric');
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
  suppressRequests = false,
}: UseGriffinLyricsInput): GriffinLyricsState {
  const translate = useT();
  const appLocale = useLocale((s) => s.locale);
  const settings = useGriffinTranslationSettings();
  const targetLanguage = settings.translationLanguage || appLocale || resolveTargetLanguage(settings.translationLanguage);
  const furiganaScript = settings.furiganaHangul ? 'hangul' : 'hiragana';

  const slots = useMemo(() => flattenLyrics(lines), [lines]);
  const lineTexts = useMemo(() => lines.map((l) => l.text), [lines]);
  const furiganaAvailable = useMemo(
    () => Boolean(desktop?.griffinClaude) && furiganaWanted(lineTexts),
    [lineTexts],
  );

  // GRIFFIN: scope overlay toggles and one-shot fresh flags strictly by active lyricsKey (A6, B8).
  const lyricsKey = useMemo(() => hashLyricsContent(trackId, lines, slots), [trackId, lines, slots]);
  const autoBasisKey = `${settings.autoTranslate ? 1 : 0}:${targetLanguage}`;
  const autoTranslateDefault = useMemo(
    () => settings.autoTranslate && lines.length > 0 && !looksAlreadyIn(lineTexts, targetLanguage),
    [settings.autoTranslate, lines.length, lineTexts, targetLanguage],
  );

  const [translationToggle, setTranslationToggle] = useState<{
    lyricsKey: string;
    autoBasisKey: string;
    on: boolean;
  } | null>(null);
  const [readingToggle, setReadingToggle] = useState<{
    lyricsKey: string;
    on: boolean;
    forceClaude: boolean;
  } | null>(null);
  const [furiganaToggle, setFuriganaToggle] = useState<{
    lyricsKey: string;
    on: boolean;
  } | null>(null);
  const [freshRequest, setFreshRequest] = useState<{ lyricsKey: string; nonce: number }>({
    lyricsKey: '',
    nonce: 0,
  });
  const [readingFreshRequest, setReadingFreshRequest] = useState<{ lyricsKey: string; nonce: number }>({
    lyricsKey: '',
    nonce: 0,
  });
  // GRIFFIN (B8): monotonic one-shot nonces & high-water marks so consumed refreshes can never replay on A -> B -> A.
  const freshSeqRef = useRef(0);
  const readingFreshSeqRef = useRef(0);
  const consumedFreshSeqRef = useRef(0);
  const consumedReadingFreshSeqRef = useRef(0);

  const translationOn =
    translationToggle &&
    translationToggle.lyricsKey === lyricsKey &&
    translationToggle.autoBasisKey === autoBasisKey
      ? translationToggle.on
      : autoTranslateDefault;
  const readingOn = readingToggle?.lyricsKey === lyricsKey ? readingToggle.on : false;
  const forceClaudeReading = readingToggle?.lyricsKey === lyricsKey ? readingToggle.forceClaude : false;
  const furiganaOn = furiganaToggle?.lyricsKey === lyricsKey ? furiganaToggle.on : false;
  const freshNonce = freshRequest.lyricsKey === lyricsKey ? freshRequest.nonce : 0;
  const readingFreshNonce = readingFreshRequest.lyricsKey === lyricsKey ? readingFreshRequest.nonce : 0;

  const currentLyricsKeyRef = useRef(lyricsKey);
  currentLyricsKeyRef.current = lyricsKey;
  const furiganaToggleRef = useRef(furiganaToggle);
  furiganaToggleRef.current = furiganaToggle;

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

  const [translationMap, setTranslationMap] = useState<{
    lyricsKey: string;
    slots: LyricSlotInput[];
    texts: string[];
  } | null>(null);
  const [readingMap, setReadingMap] = useState<{
    lyricsKey: string;
    slots: LyricSlotInput[];
    texts: string[];
  } | null>(null);
  const [furiganaMap, setFuriganaMap] = useState<{
    lyricsKey: string;
    slots: LyricSlotInput[];
    texts: Array<string | null>;
  } | null>(null);

  // Track/lyrics-content change cleanup: discard stale per-key toggles, forced pronunciation, and pending one-shot requests (B8).
  const prevLyricsKeyRef = useRef<string>('');
  useEffect(() => {
    if (prevLyricsKeyRef.current === lyricsKey) return;
    prevLyricsKeyRef.current = lyricsKey;
    setTranslationToggle(null);
    setReadingToggle(null);
    setFuriganaToggle(null);
    setFreshRequest({ lyricsKey: '', nonce: 0 });
    setReadingFreshRequest({ lyricsKey: '', nonce: 0 });
    consumedFreshSeqRef.current = Math.max(consumedFreshSeqRef.current, freshSeqRef.current);
    consumedReadingFreshSeqRef.current = Math.max(consumedReadingFreshSeqRef.current, readingFreshSeqRef.current);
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
  }, [lyricsKey]);

  // Translation effect (Claude IPC -> automatic Google Translate fallback)
  useEffect(() => {
    if (suppressRequests || !translationOn || !trackId || slots.length === 0) {
      setTranslating(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const activeLyricsKey = lyricsKey;
    const isFresh = freshNonce > 0 && freshNonce > consumedFreshSeqRef.current;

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
          if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
          if (status.hasKey) {
            // GRIFFIN: consume one-shot fresh flag immediately before invoking IPC (B8).
            if (isFresh) consumedFreshSeqRef.current = Math.max(consumedFreshSeqRef.current, freshNonce);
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
              claudeEnabled: settings.claudeEnabled,
            });
            if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
            if (res.ok && res.texts && res.texts.length === slots.length) {
              const src = res.sourceLanguage ?? 'und';
              setSourceLanguage(src);
              if (sameLanguage(src, targetLanguage)) {
                setIsSameLanguage(true);
                setTranslationMap(null);
              } else {
                const keptOwn = keepOwnLines(slots, res.texts, targetLanguage);
                setTranslationMap({ lyricsKey: activeLyricsKey, slots, texts: keptOwn });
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
          if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
          fellBack = true;
          failure = 'ERROR';
        }
      }

      if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
      if (isFresh) consumedFreshSeqRef.current = Math.max(consumedFreshSeqRef.current, freshNonce);
      // Automatic Google Translate fallback (or primary when Claude is disabled / has no key)
      const gRes = await googleTranslateLyrics(trackId, lines, targetLanguage, {
        fresh: isFresh,
        signal: controller.signal,
      });
      if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
      setClaudeFellBack(fellBack);
      setClaudeFailure(failure);

      if (gRes.kind === 'same_language') {
        setSourceLanguage(gRes.language);
        setIsSameLanguage(true);
        setTranslationMap(null);
      } else if (gRes.kind === 'translated') {
        setSourceLanguage(gRes.sourceLanguage);
        setTranslationMap({ lyricsKey: activeLyricsKey, slots: gRes.slots, texts: gRes.texts });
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
    suppressRequests,
    translationOn,
    lyricsKey,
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
    if (suppressRequests || !readingOn || !trackId || slots.length === 0) {
      setReadingLoading(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const activeLyricsKey = lyricsKey;
    const isFreshReading = readingFreshNonce > 0 && readingFreshNonce > consumedReadingFreshSeqRef.current;
    setReadingLoading(true);

    void (async () => {
      const claudeApi = desktop?.griffinClaude;
      const wantClaude = (settings.pronunciationMode === 'claude' || forceClaudeReading) && settings.claudeEnabled && claudeApi;

      if (wantClaude) {
        try {
          const status = await claudeApi.getStatus();
          if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
          if (status.hasKey) {
            // GRIFFIN: consume one-shot fresh flag immediately before invoking IPC (B8).
            if (isFreshReading) {
              consumedReadingFreshSeqRef.current = Math.max(consumedReadingFreshSeqRef.current, readingFreshNonce);
            }
            const res = await claudeApi.reading({
              trackId,
              song: { trackId, title, artist, album },
              slots,
              targetLanguage,
              model: settings.claudeModel,
              sonnetStandIn: settings.sonnetStandIn,
              listenerInstructions: settings.listenerInstructions,
              fresh: isFreshReading,
              claudeEnabled: settings.claudeEnabled,
            });
            if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
            if (res.ok && res.texts && res.texts.length === slots.length) {
              setReadingMap({ lyricsKey: activeLyricsKey, slots, texts: res.texts });
              setReadingEngine('claude');
              setReadingLoading(false);
              return;
            }
          }
        } catch {
          if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
        }
      }

      if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
      if (isFreshReading) {
        consumedReadingFreshSeqRef.current = Math.max(consumedReadingFreshSeqRef.current, readingFreshNonce);
      }
      const toHangul = settings.pronunciationMode !== 'romaji' && canonicalLanguage(targetLanguage) === 'ko';
      const gRes = await googleRomanizeLyrics(trackId, lines, targetLanguage, {
        toHangul,
        signal: controller.signal,
      });
      if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
      if (gRes.kind === 'romanized') {
        setReadingMap({ lyricsKey: activeLyricsKey, slots: gRes.slots, texts: gRes.texts });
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
    suppressRequests,
    readingOn,
    forceClaudeReading,
    readingFreshNonce,
    lyricsKey,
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

  // Furigana effect (Japanese kanji lines only, via Claude IPC; cache-only when Claude is disabled)
  useEffect(() => {
    if (suppressRequests || !furiganaOn || !trackId || slots.length === 0 || !furiganaAvailable) {
      setFuriganaLoading(false);
      return;
    }

    const claudeApi = desktop?.griffinClaude;
    if (!claudeApi) {
      setFuriganaLoading(false);
      return;
    }

    let cancelled = false;
    const activeLyricsKey = lyricsKey;
    // GRIFFIN: verify current lyricsKey & active toggle ownership immediately before dispatching paid furigana IPC (A6).
    if (
      currentLyricsKeyRef.current !== activeLyricsKey ||
      !furiganaToggleRef.current ||
      furiganaToggleRef.current.lyricsKey !== activeLyricsKey ||
      !furiganaToggleRef.current.on
    ) {
      setFuriganaLoading(false);
      return;
    }
    setFuriganaLoading(true);

    void (async () => {
      try {
        if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
        const res = await claudeApi.furigana({
          trackId,
          song: { trackId, title, artist, album },
          slots,
          script: furiganaScript,
          model: settings.claudeModel,
          sonnetStandIn: settings.sonnetStandIn,
          claudeEnabled: settings.claudeEnabled,
          cacheOnly: !settings.claudeEnabled,
        });
        if (cancelled || currentLyricsKeyRef.current !== activeLyricsKey) return;
        if (res.ok && res.texts && res.texts.length === slots.length) {
          const verified = res.texts.map((text, idx) =>
            checkedFurigana(slots[idx]!.text, text, furiganaScript),
          );
          setFuriganaMap({ lyricsKey: activeLyricsKey, slots, texts: verified });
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
    suppressRequests,
    furiganaOn,
    furiganaAvailable,
    lyricsKey,
    trackId,
    title,
    artist,
    album,
    slots,
    furiganaScript,
    settings.claudeEnabled,
    settings.claudeModel,
    settings.sonnetStandIn,
  ]);

  // Build unified per-line overlay array aligned 1:1 with `lines`
  const overlays = useMemo<GriffinLineOverlay[]>(() => {
    let acc: GriffinLineOverlay[] = Array.from({ length: lines.length }, () => ({}));
    if (translationOn && translationMap && translationMap.lyricsKey === lyricsKey) {
      acc = applySlotTexts(lines.length, translationMap.slots, translationMap.texts, 'translation', acc);
    }
    if (readingOn && readingMap && readingMap.lyricsKey === lyricsKey) {
      acc = applySlotTexts(lines.length, readingMap.slots, readingMap.texts, 'reading', acc);
    }
    if (furiganaOn && furiganaMap && furiganaMap.lyricsKey === lyricsKey) {
      const strs = furiganaMap.texts.map((v) => v ?? '');
      acc = applySlotTexts(lines.length, furiganaMap.slots, strs, 'furigana', acc).map((ov) => ({
        ...ov,
        furigana: ov.furigana || null,
        backgroundFurigana: ov.backgroundFurigana || null,
      }));
    }
    return acc;
  }, [lines.length, lyricsKey, translationOn, translationMap, readingOn, readingMap, furiganaOn, furiganaMap]);

  const statusMessage = useMemo(() => {
    if (translationOn && isSameLanguage) return translate('aiLyrics.alreadyTargetLang');
    if (translationOn && claudeFellBack) return failureLabel(claudeFailure);
    if (translationOn && sonnetStandIn) return translate('aiLyrics.sonnetStandInNotice');
    return null;
  }, [translationOn, isSameLanguage, claudeFellBack, claudeFailure, sonnetStandIn, translate, appLocale]);

  const toggleTranslation = useCallback(() => {
    setTranslationToggle((prev) => {
      const currentOn =
        prev && prev.lyricsKey === lyricsKey && prev.autoBasisKey === autoBasisKey ? prev.on : autoTranslateDefault;
      return { lyricsKey, autoBasisKey, on: !currentOn };
    });
  }, [lyricsKey, autoBasisKey, autoTranslateDefault]);

  const retranslateFresh = useCallback(() => {
    const nonce = ++freshSeqRef.current;
    setTranslationToggle({ lyricsKey, autoBasisKey, on: true });
    setFreshRequest({ lyricsKey, nonce });
  }, [lyricsKey, autoBasisKey]);

  const toggleReading = useCallback(() => {
    setReadingToggle((prev) => {
      const currentOn = prev?.lyricsKey === lyricsKey ? prev.on : false;
      return { lyricsKey, on: !currentOn, forceClaude: false };
    });
  }, [lyricsKey]);

  const requestClaudeReadingOnce = useCallback(() => {
    const nonce = ++readingFreshSeqRef.current;
    setReadingToggle({ lyricsKey, on: true, forceClaude: true });
    setReadingFreshRequest({ lyricsKey, nonce });
  }, [lyricsKey]);

  const toggleFurigana = useCallback(() => {
    if (!furiganaAvailable) return;
    setFuriganaToggle((prev) => {
      const currentOn = prev?.lyricsKey === lyricsKey ? prev.on : false;
      return { lyricsKey, on: !currentOn };
    });
  }, [furiganaAvailable, lyricsKey]);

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
