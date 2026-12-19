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
import { activeAiModel, resolveTargetLanguage, useGriffinTranslationSettings } from './translationSettings';
import type {
  AiProviderId,
  ClaudeFailure,
  GriffinLineOverlay,
  GriffinLyricsState,
  LyricSlotInput,
  ReadingEngine,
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

function failureLabel(failure: ClaudeFailure | null, provider: AiProviderId): string {
  if (provider === 'gemini') {
    switch (failure) {
      case 'BUDGET':
      case 'DAILY_BUDGET':
        return t('aiLyrics.geminiFailBudget');
      case 'KEY_REJECTED':
        return t('aiLyrics.geminiFailKeyRejected');
      case 'COOLDOWN':
      case 'RATE_LIMIT':
      case 'OVERLOADED':
        return t('aiLyrics.geminiFailBusy');
      case 'MODEL_GONE':
        return t('aiLyrics.geminiFailModelGone');
      case 'REFUSAL':
        return t('aiLyrics.geminiFailRefusal');
      case 'TIMEOUT':
      case 'NETWORK':
        return t('aiLyrics.geminiFailNetwork');
      default:
        return t('aiLyrics.geminiFailGeneric');
    }
  }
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

function providerDisplayName(provider: AiProviderId): string {
  return provider === 'gemini' ? 'Gemini' : 'Claude';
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
 * Orchestrates Griffin AI lyrics overlays (translation with selected Claude/Gemini -> Google fallback,
 * free/AI pronunciation reading, Japanese kanji furigana, and song background prefetch).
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
  const provider: AiProviderId = settings.aiProvider;
  const activeModel = activeAiModel(settings);
  const settingsGeneration = settings.settingsGeneration;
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
  // P2-06: Result & engine ownership key includes `(provider, model)` so switching clears stale overlays immediately while preserving user toggles.
  const resultOwnerKey = `${lyricsKey}|${provider}|${activeModel}`;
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
  const currentResultOwnerKeyRef = useRef(resultOwnerKey);
  currentResultOwnerKeyRef.current = resultOwnerKey;
  const furiganaToggleRef = useRef(furiganaToggle);
  furiganaToggleRef.current = furiganaToggle;

  const [translating, setTranslating] = useState(false);
  const [readingLoading, setReadingLoading] = useState(false);
  const [furiganaLoading, setFuriganaLoading] = useState(false);

  const [translationMeta, setTranslationMeta] = useState<{
    ownerKey: string;
    sourceLanguage: string | null;
    isSameLanguage: boolean;
    claudeFellBack: boolean;
    failedProvider: AiProviderId;
    claudeFailure: ClaudeFailure | null;
    sonnetStandIn: boolean;
  } | null>(null);

  const [translationMap, setTranslationMap] = useState<{
    ownerKey: string;
    slots: LyricSlotInput[];
    texts: string[];
    engine: TranslationEngine;
  } | null>(null);
  const [readingMap, setReadingMap] = useState<{
    ownerKey: string;
    slots: LyricSlotInput[];
    texts: string[];
    engine: ReadingEngine;
  } | null>(null);
  const [furiganaMap, setFuriganaMap] = useState<{
    ownerKey: string;
    slots: LyricSlotInput[];
    texts: Array<string | null>;
  } | null>(null);

  const activeTranslation = translationMap && translationMap.ownerKey === resultOwnerKey ? translationMap : null;
  const activeReading = readingMap && readingMap.ownerKey === resultOwnerKey ? readingMap : null;
  const activeFurigana = furiganaMap && furiganaMap.ownerKey === resultOwnerKey ? furiganaMap : null;
  const activeMeta = translationMeta && translationMeta.ownerKey === resultOwnerKey ? translationMeta : null;

  const translationEngine: TranslationEngine | null = activeTranslation ? activeTranslation.engine : null;
  const readingEngine: ReadingEngine | null = activeReading ? activeReading.engine : null;
  const sourceLanguage = activeMeta?.sourceLanguage ?? null;
  const isSameLanguage = activeMeta?.isSameLanguage ?? false;
  const claudeFellBack = activeMeta?.claudeFellBack ?? false;
  const failedProvider = activeMeta?.failedProvider ?? provider;
  const claudeFailure = activeMeta?.claudeFailure ?? null;
  const sonnetStandIn = activeMeta?.sonnetStandIn ?? false;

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
    setTranslationMeta(null);
  }, [lyricsKey]);

  // Translation effect (Selected AI IPC -> automatic Google Translate fallback)
  useEffect(() => {
    if (suppressRequests || !translationOn || !trackId || slots.length === 0) {
      setTranslating(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const activeLyricsKey = lyricsKey;
    const activeOwnerKey = resultOwnerKey;
    const isFresh = freshNonce > 0 && freshNonce > consumedFreshSeqRef.current;

    const isStillCurrent = () =>
      !cancelled &&
      currentLyricsKeyRef.current === activeLyricsKey &&
      currentResultOwnerKeyRef.current === activeOwnerKey;

    setTranslating(true);
    setTranslationMeta({
      ownerKey: activeOwnerKey,
      sourceLanguage: null,
      isSameLanguage: false,
      claudeFellBack: false,
      failedProvider: provider,
      claudeFailure: null,
      sonnetStandIn: false,
    });

    void (async () => {
      let fellBack = false;
      let failure: ClaudeFailure | null = null;
      const claudeApi = desktop?.griffinClaude;

      if (settings.claudeEnabled && claudeApi) {
        try {
          const status =
            provider === 'claude' ? await claudeApi.getStatus() : await claudeApi.getStatus('gemini');
          if (!isStillCurrent()) return;
          if (status.hasKey) {
            // GRIFFIN: consume one-shot fresh flag immediately before invoking IPC (B8).
            if (isFresh) consumedFreshSeqRef.current = Math.max(consumedFreshSeqRef.current, freshNonce);
            const res = await claudeApi.translate({
              trackId,
              song: { trackId, title, artist, album },
              slots,
              targetLanguage,
              provider,
              model: activeModel,
              speech: settings.translationSpeech,
              mode: settings.translationMode,
              sonnetStandIn: settings.sonnetStandIn,
              listenerInstructions: settings.listenerInstructions,
              songBackground: settings.songBackground,
              widenWhenMissing: settings.widenWhenMissing,
              fresh: isFresh,
              claudeEnabled: settings.claudeEnabled,
              settingsGeneration,
            });
            if (!isStillCurrent()) return;
            if (res.ok && res.texts && res.texts.length === slots.length) {
              const src = res.sourceLanguage ?? 'und';
              if (sameLanguage(src, targetLanguage)) {
                // P2-06: Clear translation map & engine on same-language branch so no stale badge remains.
                setTranslationMap(null);
                setTranslationMeta({
                  ownerKey: activeOwnerKey,
                  sourceLanguage: src,
                  isSameLanguage: true,
                  claudeFellBack: false,
                  failedProvider: provider,
                  claudeFailure: null,
                  sonnetStandIn: false,
                });
              } else {
                const keptOwn = keepOwnLines(slots, res.texts, targetLanguage);
                setTranslationMap({
                  ownerKey: activeOwnerKey,
                  slots,
                  texts: keptOwn,
                  engine: res.provider ?? provider,
                });
                setTranslationMeta({
                  ownerKey: activeOwnerKey,
                  sourceLanguage: src,
                  isSameLanguage: false,
                  claudeFellBack: false,
                  failedProvider: provider,
                  claudeFailure: null,
                  sonnetStandIn: Boolean(res.sonnetStandIn),
                });
              }
              setTranslating(false);
              return;
            }
            fellBack = true;
            failure = res.failure ?? 'ERROR';
          }
        } catch {
          if (!isStillCurrent()) return;
          fellBack = true;
          failure = 'ERROR';
        }
      }

      if (!isStillCurrent()) return;
      if (isFresh) consumedFreshSeqRef.current = Math.max(consumedFreshSeqRef.current, freshNonce);
      // Automatic Google Translate fallback (or primary when AI is disabled / has no key)
      const gRes = await googleTranslateLyrics(trackId, lines, targetLanguage, {
        fresh: isFresh,
        signal: controller.signal,
      });
      if (!isStillCurrent()) return;

      if (gRes.kind === 'same_language') {
        setTranslationMap(null);
        setTranslationMeta({
          ownerKey: activeOwnerKey,
          sourceLanguage: gRes.language,
          isSameLanguage: true,
          claudeFellBack: fellBack,
          failedProvider: provider,
          claudeFailure: failure,
          sonnetStandIn: false,
        });
      } else if (gRes.kind === 'translated') {
        setTranslationMap({
          ownerKey: activeOwnerKey,
          slots: gRes.slots,
          texts: gRes.texts,
          engine: 'google',
        });
        setTranslationMeta({
          ownerKey: activeOwnerKey,
          sourceLanguage: gRes.sourceLanguage,
          isSameLanguage: false,
          claudeFellBack: fellBack,
          failedProvider: provider,
          claudeFailure: failure,
          sonnetStandIn: false,
        });
      } else {
        setTranslationMap(null);
        setTranslationMeta({
          ownerKey: activeOwnerKey,
          sourceLanguage: null,
          isSameLanguage: false,
          claudeFellBack: fellBack,
          failedProvider: provider,
          claudeFailure: failure,
          sonnetStandIn: false,
        });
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
    resultOwnerKey,
    trackId,
    title,
    artist,
    album,
    lines,
    slots,
    targetLanguage,
    provider,
    activeModel,
    settingsGeneration,
    settings.claudeEnabled,
    settings.translationSpeech,
    settings.translationMode,
    settings.sonnetStandIn,
    settings.listenerInstructions,
    settings.songBackground,
    settings.widenWhenMissing,
    freshNonce,
  ]);

  // Pronunciation / Reading effect (free HangulReading, AI reading, or Romaji)
  useEffect(() => {
    if (suppressRequests || !readingOn || !trackId || slots.length === 0) {
      setReadingLoading(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const activeLyricsKey = lyricsKey;
    const activeOwnerKey = resultOwnerKey;
    const isFreshReading = readingFreshNonce > 0 && readingFreshNonce > consumedReadingFreshSeqRef.current;
    const isStillCurrent = () =>
      !cancelled &&
      currentLyricsKeyRef.current === activeLyricsKey &&
      currentResultOwnerKeyRef.current === activeOwnerKey;

    setReadingLoading(true);

    void (async () => {
      const claudeApi = desktop?.griffinClaude;
      const wantAi = (settings.pronunciationMode === 'claude' || forceClaudeReading) && settings.claudeEnabled && claudeApi;

      if (wantAi) {
        try {
          const status =
            provider === 'claude' ? await claudeApi.getStatus() : await claudeApi.getStatus('gemini');
          if (!isStillCurrent()) return;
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
              provider,
              model: activeModel,
              sonnetStandIn: settings.sonnetStandIn,
              listenerInstructions: settings.listenerInstructions,
              fresh: isFreshReading,
              claudeEnabled: settings.claudeEnabled,
              settingsGeneration,
            });
            if (!isStillCurrent()) return;
            if (res.ok && res.texts && res.texts.length === slots.length) {
              setReadingMap({
                ownerKey: activeOwnerKey,
                slots,
                texts: res.texts,
                engine: res.provider ?? provider,
              });
              setReadingLoading(false);
              return;
            }
          }
        } catch {
          if (!isStillCurrent()) return;
        }
      }

      if (!isStillCurrent()) return;
      if (isFreshReading) {
        consumedReadingFreshSeqRef.current = Math.max(consumedReadingFreshSeqRef.current, readingFreshNonce);
      }
      const toHangul = settings.pronunciationMode !== 'romaji' && canonicalLanguage(targetLanguage) === 'ko';
      const gRes = await googleRomanizeLyrics(trackId, lines, targetLanguage, {
        toHangul,
        signal: controller.signal,
      });
      if (!isStillCurrent()) return;
      if (gRes.kind === 'romanized') {
        setReadingMap({
          ownerKey: activeOwnerKey,
          slots: gRes.slots,
          texts: gRes.texts,
          engine: gRes.usedHangul ? 'hangul' : 'romaji',
        });
      } else {
        setReadingMap(null);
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
    resultOwnerKey,
    trackId,
    title,
    artist,
    album,
    lines,
    slots,
    targetLanguage,
    provider,
    activeModel,
    settingsGeneration,
    settings.pronunciationMode,
    settings.claudeEnabled,
    settings.sonnetStandIn,
    settings.listenerInstructions,
  ]);

  // Furigana effect (Japanese kanji lines only, via selected AI IPC; cache-only when AI is disabled)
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
    const activeOwnerKey = resultOwnerKey;
    const isStillCurrent = () =>
      !cancelled &&
      currentLyricsKeyRef.current === activeLyricsKey &&
      currentResultOwnerKeyRef.current === activeOwnerKey;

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
        if (!isStillCurrent()) return;
        const res = await claudeApi.furigana({
          trackId,
          song: { trackId, title, artist, album },
          slots,
          script: furiganaScript,
          provider,
          model: activeModel,
          sonnetStandIn: settings.sonnetStandIn,
          claudeEnabled: settings.claudeEnabled,
          cacheOnly: !settings.claudeEnabled,
          settingsGeneration,
        });
        if (!isStillCurrent()) return;
        if (res.ok && res.texts && res.texts.length === slots.length) {
          const verified = res.texts.map((text, idx) =>
            checkedFurigana(slots[idx]!.text, text, furiganaScript),
          );
          setFuriganaMap({ ownerKey: activeOwnerKey, slots, texts: verified });
        } else {
          setFuriganaMap(null);
        }
      } catch {
        if (isStillCurrent()) setFuriganaMap(null);
      } finally {
        if (isStillCurrent()) setFuriganaLoading(false);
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
    resultOwnerKey,
    trackId,
    title,
    artist,
    album,
    slots,
    furiganaScript,
    provider,
    activeModel,
    settingsGeneration,
    settings.claudeEnabled,
    settings.sonnetStandIn,
  ]);

  // Build unified per-line overlay array aligned 1:1 with `lines`
  const overlays = useMemo<GriffinLineOverlay[]>(() => {
    let acc: GriffinLineOverlay[] = Array.from({ length: lines.length }, () => ({}));
    if (translationOn && activeTranslation) {
      acc = applySlotTexts(lines.length, activeTranslation.slots, activeTranslation.texts, 'translation', acc);
    }
    if (readingOn && activeReading) {
      acc = applySlotTexts(lines.length, activeReading.slots, activeReading.texts, 'reading', acc);
    }
    if (furiganaOn && activeFurigana) {
      const strs = activeFurigana.texts.map((v) => v ?? '');
      acc = applySlotTexts(lines.length, activeFurigana.slots, strs, 'furigana', acc).map((ov) => ({
        ...ov,
        furigana: ov.furigana || null,
        backgroundFurigana: ov.backgroundFurigana || null,
      }));
    }
    return acc;
  }, [lines.length, translationOn, activeTranslation, readingOn, activeReading, furiganaOn, activeFurigana]);

  const statusMessage = useMemo(() => {
    if (translationOn && isSameLanguage) return translate('aiLyrics.alreadyTargetLang');
    if (translationOn && claudeFellBack) return failureLabel(claudeFailure, failedProvider);
    if (translationOn && sonnetStandIn) return translate('aiLyrics.sonnetStandInNotice');
    return null;
  }, [translationOn, isSameLanguage, claudeFellBack, claudeFailure, failedProvider, sonnetStandIn, translate, appLocale]);

  const engineBadge = useMemo(() => {
    // P2-06: Only display the badge when an active translation/reading owned by the current (provider, model) actually exists.
    if (translationOn && activeTranslation && (translationEngine === 'claude' || translationEngine === 'gemini')) {
      return translate('aiLyrics.badgeTranslatedBy', { provider: providerDisplayName(translationEngine) });
    }
    if (readingOn && activeReading && (readingEngine === 'claude' || readingEngine === 'gemini')) {
      return translate('aiLyrics.badgeReadingBy', { provider: providerDisplayName(readingEngine) });
    }
    return null;
  }, [translationOn, activeTranslation, translationEngine, readingOn, activeReading, readingEngine, translate, appLocale]);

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
    aiProvider: provider,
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
    engineBadge,
    toggleTranslation,
    retranslateFresh,
    toggleReading,
    requestClaudeReadingOnce,
    toggleFurigana,
    lines,
  };
}
