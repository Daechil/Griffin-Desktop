import { RefreshCw, Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PillLoader } from '@/components/PillLoader';
import { desktop } from '@/desktop';
import { useLocale, useT } from '@/i18n';
import { activeAiModel, resolveTargetLanguage, useGriffinTranslationSettings } from './translationSettings';
import type { AiProviderId, SongBackground, SongMeaning } from './types';

export interface SongMeaningModalProps {
  trackId: string;
  title: string;
  artist: string;
  album?: string | null;
  lines: string[];
  /** Locks automatic & manual requests while switching tracks (B1). */
  locked?: boolean;
  onClose: () => void;
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const IPV4_RE = /^\d+(?:\.\d+){3}$/;

function isValidVerifiedSourceHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^www\./, '').replace(/\/+$/, '');
  if (host.length < 4 || host.length > 253) return false;
  if (/[\s/?#:@\\]/.test(host)) return false;
  if (
    host === 'vertexaisearch.cloud.google.com' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    IPV4_RE.test(host)
  ) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  return labels.every((l) => DOMAIN_LABEL_RE.test(l)) && TLD_RE.test(labels[labels.length - 1]!);
}

function providerLabel(provider: AiProviderId): string {
  return provider === 'gemini' ? 'Gemini' : 'Claude';
}

/**
 * Modal displaying AI song explanation (`summary`, `meaning`, `highlights`)
 * alongside any web-researched `SongBackground` (`background`, `notes`, `sources`, `confidence`).
 */
export function SongMeaningModal({
  trackId,
  title,
  artist,
  album,
  lines,
  locked = false,
  onClose,
}: SongMeaningModalProps) {
  const t = useT();
  const appLocale = useLocale((s) => s.locale);
  const settings = useGriffinTranslationSettings();
  const provider: AiProviderId = settings.aiProvider;
  const activeModel = activeAiModel(settings);
  const isGemini = provider === 'gemini';
  const targetLanguage = settings.translationLanguage || appLocale || resolveTargetLanguage(settings.translationLanguage);

  const [loading, setLoading] = useState(true);
  const [meaning, setMeaning] = useState<SongMeaning | null>(null);
  const [background, setBackground] = useState<SongBackground | null>(null);
  const [meaningProvider, setMeaningProvider] = useState<AiProviderId>(provider);
  const [errorKind, setErrorKind] = useState<'none' | 'no_key' | 'disabled' | 'unavailable'>('none');

  // Stabilize lyric lines by content so parent re-renders with a fresh array instance never re-trigger fetches.
  const linesSignature = useMemo(() => lines.join('\u0000'), [lines]);
  const stableLines = useMemo(() => lines.slice(), [linesSignature]);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current++;
    };
  }, []);

  const load = useCallback(
    async (fresh: boolean) => {
      if (locked || !trackId) return;
      const seq = ++requestSeqRef.current;
      const isCurrent = () => mountedRef.current && seq === requestSeqRef.current;

      const api = desktop?.griffinClaude;
      if (!api) {
        if (!isCurrent()) return;
        setMeaning(null);
        setBackground(null);
        setErrorKind('no_key');
        setLoading(false);
        return;
      }
      setLoading(true);
      setErrorKind('none');
      try {
        const allowPaid = settings.claudeEnabled;
        const res = await api.explainSong({
          trackId,
          title,
          artist,
          album,
          lines: stableLines,
          targetLanguage,
          provider,
          model: activeModel,
          songBackground: settings.songBackground,
          widenWhenMissing: settings.widenWhenMissing,
          listenerInstructions: settings.listenerInstructions,
          fresh: allowPaid ? fresh : false,
          cacheOnly: !allowPaid,
          claudeEnabled: allowPaid,
          settingsGeneration: settings.settingsGeneration,
        });
        if (!isCurrent()) return;
        if (res.kind === 'ready') {
          setMeaning(res.meaning);
          setBackground(res.background ?? null);
          setMeaningProvider(res.provider ?? provider);
        } else if (res.kind === 'no_key') {
          setMeaning(null);
          setBackground(null);
          setErrorKind('no_key');
        } else if (res.kind === 'disabled') {
          setMeaning(null);
          setBackground(null);
          setErrorKind('disabled');
        } else {
          setMeaning(null);
          setBackground(null);
          setErrorKind('unavailable');
        }
      } catch {
        if (!isCurrent()) return;
        setMeaning(null);
        setBackground(null);
        setErrorKind('unavailable');
      } finally {
        if (isCurrent()) {
          setLoading(false);
        }
      }
    },
    [
      trackId,
      title,
      artist,
      album,
      stableLines,
      targetLanguage,
      locked,
      provider,
      activeModel,
      settings.settingsGeneration,
      settings.claudeEnabled,
      settings.songBackground,
      settings.widenWhenMissing,
      settings.listenerInstructions,
    ],
  );

  useEffect(() => {
    if (locked || !trackId) return;
    void load(false);
  }, [load, locked, trackId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const displayedBg = background?.found ? background.background : meaning?.background || '';
  const rawDisplayedSources =
    background?.found && background.sources.length > 0
      ? background.sources
      : meaning?.backgroundSources ?? [];
  // P1-08: Defensively enforce strict verified hostname filtering on Gemini background sources in the UI.
  const displayedSources =
    meaningProvider === 'gemini'
      ? rawDisplayedSources
          .map((s) => s.trim().toLowerCase().replace(/^www\./, ''))
          .filter((s, idx, arr) => isValidVerifiedSourceHost(s) && arr.indexOf(s) === idx)
      : rawDisplayedSources;

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid place-items-center bg-scrim pt-12"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="flex max-h-[min(740px,calc(100vh-56px))] w-[min(560px,calc(100vw-32px))] flex-col rounded-[20px] border-[0.5px] border-vibrant-divider bg-page shadow-[0_24px_64px_var(--dialogShadowColor)]"
        role="dialog"
        aria-modal="true"
        aria-label={t('lyrics.songMeaning')}
      >
        <header className="flex items-center justify-between gap-3 border-b-[0.5px] border-divider px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Sparkles size={15} className="flex-none text-key" />
              <h2 className="truncate type-title-2-emphasized">{t('lyrics.songMeaning')}</h2>
              {meaning && !loading && (
                <span
                  data-meaning-provider-badge=""
                  className="flex-none rounded-pill bg-quaternary px-2 py-0.5 text-[11px] font-semibold text-secondary"
                >
                  {providerLabel(meaningProvider)}
                </span>
              )}
            </div>
            <p className="truncate type-callout text-secondary">
              {title}
              {artist ? ` · ${artist}` : ''}
            </p>
          </div>
          <div className="flex flex-none items-center gap-1.5">
            <button
              type="button"
              className="grid size-[30px] place-items-center rounded-full bg-quaternary text-secondary transition-colors hover:bg-tertiary/30 hover:text-primary disabled:opacity-40"
              aria-label={t('meaning.refreshAria')}
              title={t('aiLyrics.refresh')}
              disabled={locked || loading || !settings.claudeEnabled}
              onClick={() => {
                if (!locked) void load(true);
              }}
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              className="grid size-[30px] place-items-center rounded-full bg-quaternary text-secondary transition-colors hover:bg-tertiary/30 hover:text-primary"
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-3 py-12 text-secondary">
              <PillLoader size={24} />
              <p className="type-callout">
                {isGemini ? t('meaning.analyzingGemini') : t('meaning.analyzing')}
              </p>
            </div>
          ) : errorKind === 'no_key' ? (
            <div className="rounded-[14px] bg-quinary px-4 py-5 text-center">
              <p className="type-body-emphasized text-primary">
                {isGemini ? t('meaning.geminiNoKeyTitle') : t('meaning.noKeyTitle')}
              </p>
              <p className="mt-1 type-callout text-secondary">
                {isGemini ? t('meaning.geminiNoKeyDetail') : t('meaning.noKeyDetail')}
              </p>
            </div>
          ) : errorKind === 'disabled' ? (
            <div className="rounded-[14px] bg-quinary px-4 py-5 text-center">
              <p className="type-body-emphasized text-primary">
                {isGemini ? t('meaning.geminiDisabledTitle') : t('meaning.disabledTitle')}
              </p>
              <p className="mt-1 type-callout text-secondary">
                {isGemini ? t('meaning.geminiDisabledDetail') : t('meaning.disabledDetail')}
              </p>
            </div>
          ) : errorKind === 'unavailable' || !meaning ? (
            <div className="rounded-[14px] bg-quinary px-4 py-5 text-center">
              <p className="type-body-emphasized text-primary">{t('meaning.unavailableTitle')}</p>
              <p className="mt-1 type-callout text-secondary">
                {isGemini ? t('meaning.geminiUnavailableDetail') : t('meaning.unavailableDetail')}
              </p>
            </div>
          ) : (
            <>
              <section className="rounded-[14px] bg-quinary px-4 py-3.5 ring-1 ring-white/10">
                <p className="type-body-emphasized text-primary">{meaning.summary}</p>
              </section>

              <section className="flex flex-col gap-2.5 px-1">
                <h3 className="type-subhead-emphasized uppercase tracking-[0.06em] text-secondary">
                  {t('meaning.heading')}
                </h3>
                {meaning.meaning.split(/\n{2,}/).map((para, idx) => (
                  <p key={idx} className="type-body-tall text-primary/90">
                    {para.trim()}
                  </p>
                ))}
              </section>

              {meaning.highlights.length > 0 && (
                <section className="flex flex-col gap-2">
                  <h3 className="px-1 type-subhead-emphasized uppercase tracking-[0.06em] text-secondary">
                    {t('meaning.keyLines')}
                  </h3>
                  <div className="flex flex-col gap-2">
                    {meaning.highlights.map((item, idx) => (
                      <div key={idx} className="rounded-[12px] bg-quinary px-3.5 py-2.5 ring-1 ring-white/10">
                        <p className="type-callout-emphasized text-primary">“{item.line}”</p>
                        <p className="mt-1 type-callout text-secondary">{item.note}</p>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {displayedBg && (
                <section className="flex flex-col gap-2.5 rounded-[14px] bg-quinary px-4 py-3.5 ring-1 ring-white/10">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="type-subhead-emphasized uppercase tracking-[0.06em] text-secondary">
                      {t('meaning.webBackground')}
                    </h3>
                    {background?.confidence && (
                      <span className="rounded-pill bg-quaternary px-2 py-0.5 text-[11px] font-medium text-secondary">
                        {t('meaning.confidence', {
                          level:
                            background.confidence.toLowerCase() === 'high'
                              ? t('meaning.confidenceHigh')
                              : background.confidence.toLowerCase() === 'medium'
                                ? t('meaning.confidenceMedium')
                                : background.confidence.toLowerCase() === 'low'
                                  ? t('meaning.confidenceLow')
                                  : background.confidence,
                        })}
                      </span>
                    )}
                  </div>
                  <p className="type-body text-primary/90">{displayedBg}</p>

                  {background?.notes && background.notes.length > 0 && (
                    <div className="flex flex-col gap-1.5 border-t-[0.5px] border-divider pt-2.5">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-secondary">
                        {t('meaning.expressionNotes')}
                      </p>
                      {background.notes.map((n, i) => (
                        <div key={i} className="type-callout">
                          <span className="font-semibold text-primary">{n.phrase}</span>
                          <span className="text-secondary"> — {n.meaning}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {displayedSources.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {displayedSources.map((src) => (
                        <span
                          key={src}
                          className="rounded-pill bg-quaternary px-2.5 py-0.5 text-[11px] text-secondary"
                        >
                          {src}
                        </span>
                      ))}
                    </div>
                  )}
                </section>
              )}

              <p className="px-1 text-[11px] text-tertiary">
                {t('meaning.attribution', { provider: providerLabel(meaningProvider) })}
              </p>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
