import { useCallback, useEffect, useState } from 'react';
import { validateClaudeApiKey, type ClaudeApiKeyValidationError } from '@bitchord/shared/griffin/claudeKey';
import { LiquidSwitch } from '@/components/LiquidSwitch';
import { desktop } from '@/desktop';
import { useT, type I18nKey } from '@/i18n';
import { useGriffinTranslationSettings } from './translationSettings';
import {
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  type ClaudeCacheStats,
  type ClaudeDiagnosticsEntry,
  type ClaudeModelId,
  type ClaudeStatus,
  type ClaudeUsageSnapshot,
  type PronunciationMode,
  type SubLineSize,
  type TranslationMode,
  type TranslationSpeech,
} from './types';

const section = 'mx-1 mt-5 mb-1.5 type-subhead-emphasized uppercase tracking-[0.06em] text-secondary';
const note = 'mx-1 mb-2.5 type-callout text-secondary';
const group = 'overflow-hidden rounded-[14px] bg-quinary ring-1 ring-white/10';
const row = 'flex items-center justify-between gap-4 px-4 py-3 [&+&]:border-t-[0.5px] [&+&]:border-t-divider';
const selectClass =
  'rounded-[10px] border-0 bg-quaternary px-2.5 py-1.5 type-callout text-primary outline-none focus-visible:ring-2 focus-visible:ring-key/60';
const inputClass =
  'min-w-0 flex-1 rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-callout text-primary outline-none placeholder:text-tertiary focus-visible:ring-2 focus-visible:ring-key/60';
const smallBtn =
  'flex-none rounded-pill bg-quaternary px-3 py-1.5 type-callout-emphasized text-primary transition-colors hover:bg-tertiary/30 disabled:opacity-45';
const primaryBtn =
  'flex-none rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white disabled:opacity-45';

const LANGUAGE_OPTIONS: { value: string; labelKey: I18nKey }[] = [
  { value: '', labelKey: 'aiLyrics.langFollowApp' },
  { value: 'ko', labelKey: 'aiLyrics.langKo' },
  { value: 'en', labelKey: 'aiLyrics.langEn' },
  { value: 'ja', labelKey: 'aiLyrics.langJa' },
  { value: 'zh-CN', labelKey: 'aiLyrics.langZhCn' },
  { value: 'zh-TW', labelKey: 'aiLyrics.langZhTw' },
  { value: 'es', labelKey: 'aiLyrics.langEs' },
  { value: 'fr', labelKey: 'aiLyrics.langFr' },
  { value: 'de', labelKey: 'aiLyrics.langDe' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatUsd(usd: number): string {
  return `$${usd.toFixed(usd >= 1 ? 2 : 4)}`;
}

/**
 * AI Lyrics & Claude settings section mounted inside `LyricsSettings.tsx`.
 * Strictly never displays or fetches raw stored API keys.
 */
export function ClaudeSettingsSection() {
  const t = useT();
  const settings = useGriffinTranslationSettings();
  const api = desktop?.griffinClaude;

  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [usage, setUsage] = useState<ClaudeUsageSnapshot | null>(null);
  const [cacheStats, setCacheStats] = useState<ClaudeCacheStats | null>(null);
  const [diagnostics, setDiagnostics] = useState<ClaudeDiagnosticsEntry[]>([]);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const [keyInput, setKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyValidationError, setKeyValidationError] = useState<ClaudeApiKeyValidationError | null>(null);
  const [limitInput, setLimitInput] = useState('5');

  const refresh = useCallback(async () => {
    if (!api) return;
    const [s, u, c] = await Promise.all([api.getStatus(), api.getUsage(), api.getCacheStats()]);
    setStatus(s);
    setUsage(u);
    setCacheStats(c);
    if (u) setLimitInput(String(u.monthlyLimitUsd));
  }, [api]);

  const refreshDiagnostics = useCallback(async () => {
    if (!api) return;
    const list = await api.getDiagnostics();
    setDiagnostics(list);
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (showDiagnostics) void refreshDiagnostics();
  }, [showDiagnostics, refreshDiagnostics]);

  const saveApiKey = async () => {
    const raw = keyInput.trim();
    if (!api || !raw) return;
    setKeyBusy(true);
    setKeyValidationError(null);
    // Clear raw key from React state immediately so failed saves never leave secret text in memory/DOM state.
    setKeyInput('');
    const validation = validateClaudeApiKey(raw);
    if (!validation.ok) {
      setKeyValidationError(validation.error);
      setKeyBusy(false);
      return;
    }
    try {
      const res = await api.setApiKey(validation.key);
      if (res && res.status) {
        setStatus(res.status);
      }
      if (!res || !res.ok) {
        if (res?.error === 'too_long' || res?.error === 'invalid_prefix' || res?.error === 'empty_or_invalid') {
          setKeyValidationError(res.error);
        } else if (!res) {
          setKeyValidationError('empty_or_invalid');
        }
      }
    } finally {
      setKeyBusy(false);
    }
  };

  const clearApiKey = async () => {
    if (!api) return;
    setKeyBusy(true);
    setKeyValidationError(null);
    setKeyInput('');
    try {
      const next = await api.clearApiKey();
      setStatus(next);
    } finally {
      setKeyBusy(false);
    }
  };

  const retryRejectedKey = async () => {
    if (!api) return;
    const next = await api.clearKeyRejection();
    setStatus(next);
  };

  const saveLimit = async () => {
    if (!api) return;
    const parsed = Number.parseFloat(limitInput);
    const clean = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    const next = await api.setMonthlyLimit(clean);
    setUsage(next);
    setLimitInput(String(next.monthlyLimitUsd));
  };

  const resetMonth = async () => {
    if (!api) return;
    const next = await api.resetUsage();
    setUsage(next);
  };

  const clearCache = async (scope: 'cache' | 'all') => {
    if (!api) return;
    await api.clearCache(scope);
    const next = await api.getCacheStats();
    setCacheStats(next);
  };

  const usagePercent =
    usage && usage.monthlyLimitUsd > 0
      ? Math.min(100, Math.round((usage.estimatedUsd / usage.monthlyLimitUsd) * 100))
      : 0;

  return (
    <div data-claude-settings-section="">
      <h3 className={section}>{t('aiLyrics.sectionTitle')}</h3>
      <p className={note}>{t('aiLyrics.sectionNote')}</p>

      <div className={group}>
        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.useClaudeTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.useClaudeDetail')}</div>
          </div>
          <LiquidSwitch checked={settings.claudeEnabled} onChange={settings.setClaudeEnabled} />
        </div>

        {api && (
          <div className={`${row} flex-col items-stretch gap-2.5`}>
            <div className="flex items-center justify-between gap-2">
              <span className="type-body-emphasized">{t('aiLyrics.apiKeyTitle')}</span>
              <span className="type-callout text-secondary">
                {status?.modelGone
                  ? t('aiLyrics.statusModelGone')
                  : status?.keyRejected
                    ? t('aiLyrics.statusKeyRejected')
                    : status?.hasKey
                      ? t('aiLyrics.statusSaved')
                      : t('aiLyrics.statusNotSet')}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="password"
                autoComplete="off"
                className={inputClass}
                aria-label={t('aiLyrics.apiKeyAria')}
                placeholder={status?.hasKey ? t('aiLyrics.keyPlaceholderReplace') : 'sk-ant-...'}
                value={keyInput}
                onChange={(e) => {
                  setKeyValidationError(null);
                  setKeyInput(e.currentTarget.value);
                }}
              />
              <button
                type="button"
                className={primaryBtn}
                disabled={keyBusy || !keyInput.trim()}
                onClick={() => void saveApiKey()}
              >
                {t('common.save')}
              </button>
              {status?.hasKey && (
                <button
                  type="button"
                  className={smallBtn}
                  disabled={keyBusy}
                  onClick={() => void clearApiKey()}
                >
                  {t('common.clear')}
                </button>
              )}
            </div>
            {keyValidationError && (
              <p className="type-callout text-red">
                {keyValidationError === 'too_long'
                  ? t('aiLyrics.keyTooLong')
                  : keyValidationError === 'invalid_prefix'
                    ? t('aiLyrics.keyInvalidPrefix')
                    : t('aiLyrics.keyInvalidChars')}
              </p>
            )}
            {status?.keyRejected && (
              <div className="flex items-center justify-between gap-2 rounded-[10px] bg-red/15 px-3 py-2 type-callout text-red">
                <span>{t('aiLyrics.keyRejectedNote')}</span>
                <button type="button" className="font-semibold underline" onClick={() => void retryRejectedKey()}>
                  {t('common.retry')}
                </button>
              </div>
            )}
            {status?.persistError && (
              <div className="flex items-center justify-between gap-2 type-callout text-red">
                <p>
                  {status.persistError.includes('OS secure storage unavailable')
                    ? t('aiLyrics.persistUnavailable')
                    : status.persistError.includes('Failed to encrypt')
                      ? t('aiLyrics.persistEncryptFailed')
                      : status.persistError.includes('Failed to delete')
                        ? t('aiLyrics.persistDeleteFailed')
                        : status.persistError.includes('Failed to write')
                          ? t('aiLyrics.persistWriteFailed')
                          : status.persistError}
                </p>
                {status.persistError.includes('Failed to delete') && status.hasKey && (
                  <button
                    type="button"
                    className="flex-none font-semibold underline"
                    disabled={keyBusy}
                    onClick={() => void clearApiKey()}
                  >
                    {t('common.retry')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div className={row}>
          <span className="type-body-emphasized">{t('aiLyrics.modelTitle')}</span>
          <select
            className={selectClass}
            aria-label={t('aiLyrics.modelAria')}
            value={settings.claudeModel}
            onChange={(e) => settings.setClaudeModel(e.currentTarget.value as ClaudeModelId)}
          >
            <option value={CLAUDE_HAIKU}>{t('aiLyrics.modelHaiku')}</option>
            <option value={CLAUDE_SONNET}>{t('aiLyrics.modelSonnet')}</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">{t('aiLyrics.targetLanguageTitle')}</span>
          <select
            className={selectClass}
            aria-label={t('aiLyrics.targetLanguageAria')}
            value={settings.translationLanguage}
            onChange={(e) => settings.setTranslationLanguage(e.currentTarget.value)}
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey)}
              </option>
            ))}
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">{t('aiLyrics.speechTitle')}</span>
          <select
            className={selectClass}
            aria-label={t('aiLyrics.speechAria')}
            value={settings.translationSpeech}
            onChange={(e) => settings.setTranslationSpeech(e.currentTarget.value as TranslationSpeech)}
          >
            <option value="auto">{t('aiLyrics.speechAuto')}</option>
            <option value="casual">{t('aiLyrics.speechCasual')}</option>
            <option value="polite">{t('aiLyrics.speechPolite')}</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">{t('aiLyrics.styleTitle')}</span>
          <select
            className={selectClass}
            aria-label={t('aiLyrics.styleAria')}
            value={settings.translationMode}
            onChange={(e) => settings.setTranslationMode(e.currentTarget.value as TranslationMode)}
          >
            <option value="natural">{t('aiLyrics.styleNatural')}</option>
            <option value="literal">{t('aiLyrics.styleLiteral')}</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">{t('aiLyrics.pronunciationTitle')}</span>
          <select
            className={selectClass}
            aria-label={t('aiLyrics.pronunciationAria')}
            value={settings.pronunciationMode}
            onChange={(e) => settings.setPronunciationMode(e.currentTarget.value as PronunciationMode)}
          >
            <option value="free">{t('aiLyrics.pronunciationFree')}</option>
            <option value="claude">{t('aiLyrics.pronunciationClaude')}</option>
            <option value="romaji">{t('aiLyrics.pronunciationRomaji')}</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">{t('aiLyrics.subLineSizeTitle')}</span>
          <select
            className={selectClass}
            aria-label={t('aiLyrics.subLineSizeAria')}
            value={String(settings.subLineSize)}
            onChange={(e) => settings.setSubLineSize(Number(e.currentTarget.value) as SubLineSize)}
          >
            <option value="0">{t('aiLyrics.sizeCompact')}</option>
            <option value="1">{t('aiLyrics.sizeNormal')}</option>
            <option value="2">{t('aiLyrics.sizeLarge')}</option>
          </select>
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.autoTranslateTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.autoTranslateDetail')}</div>
          </div>
          <LiquidSwitch checked={settings.autoTranslate} onChange={settings.setAutoTranslate} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.furiganaHangulTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.furiganaHangulDetail')}</div>
          </div>
          <LiquidSwitch checked={settings.furiganaHangul} onChange={settings.setFuriganaHangul} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.songBackgroundTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.songBackgroundDetail')}</div>
          </div>
          <LiquidSwitch checked={settings.songBackground} onChange={settings.setSongBackground} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.widenSearchTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.widenSearchDetail')}</div>
          </div>
          <LiquidSwitch checked={settings.widenWhenMissing} onChange={settings.setWidenWhenMissing} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.sonnetStandInTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.sonnetStandInDetail')}</div>
          </div>
          <LiquidSwitch checked={settings.sonnetStandIn} onChange={settings.setSonnetStandIn} />
        </div>

        <div className={`${row} flex-col items-stretch gap-2`}>
          <label className="type-body-emphasized" htmlFor="griffin-listener-instructions">
            {t('aiLyrics.listenerInstructionsTitle')}
          </label>
          <textarea
            id="griffin-listener-instructions"
            rows={2}
            className={`${inputClass} resize-none`}
            placeholder={t('aiLyrics.listenerInstructionsPlaceholder')}
            value={settings.listenerInstructions}
            onChange={(e) => settings.setListenerInstructions(e.currentTarget.value)}
          />
        </div>
      </div>

      {api && usage && (
        <>
          <h3 className={section}>{t('aiLyrics.monthlyUsageTitle')}</h3>
          <div className={group}>
            <div className={`${row} flex-col items-stretch gap-2.5`}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="type-body-emphasized">
                  {usage.month}: {formatUsd(usage.estimatedUsd)}
                  {usage.monthlyLimitUsd > 0 ? ` / ${formatUsd(usage.monthlyLimitUsd)}` : t('aiLyrics.unlimited')}
                </span>
                <span className="type-callout text-secondary">
                  {t('aiLyrics.tokenCounts', {
                    input: usage.inputTokens.toLocaleString(),
                    output: usage.outputTokens.toLocaleString(),
                  })}
                </span>
              </div>
              {usage.monthlyLimitUsd > 0 && (
                <div className="h-2 w-full overflow-hidden rounded-full bg-quaternary">
                  <div
                    className={`h-full transition-[width] duration-200 ${usage.overBudget ? 'bg-red' : 'bg-key-bg'}`}
                    style={{ width: `${usagePercent}%` }}
                  />
                </div>
              )}
              {usage.previousMonthUsd !== null && (
                <p className="type-callout text-secondary">
                  {t('aiLyrics.previousMonth', { amount: formatUsd(usage.previousMonthUsd) })}
                </p>
              )}
            </div>

            <div className={row}>
              <div className="flex items-center gap-2">
                <span className="type-body-emphasized">{t('aiLyrics.monthlyLimitTitle')}</span>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  aria-label={t('aiLyrics.monthlyLimitAria')}
                  className="w-24 rounded-[10px] border-0 bg-quaternary px-2.5 py-1 type-callout text-primary outline-none"
                  value={limitInput}
                  onChange={(e) => setLimitInput(e.currentTarget.value)}
                />
              </div>
              <div className="flex items-center gap-2">
                <button type="button" className={smallBtn} onClick={() => void saveLimit()}>
                  {t('aiLyrics.saveLimit')}
                </button>
                <button type="button" className={smallBtn} onClick={() => void resetMonth()}>
                  {t('common.reset')}
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {api && cacheStats && (
        <>
          <h3 className={section}>{t('aiLyrics.cacheDiagTitle')}</h3>
          <div className={group}>
            <div className={row}>
              <div className="min-w-0 flex-1">
                <div className="type-body-emphasized">{t('aiLyrics.storedTitle')}</div>
                <div className="type-callout text-secondary">
                  {t('aiLyrics.storedSummary', {
                    kept: cacheStats.keptFiles,
                    bytes: formatBytes(cacheStats.keptBytes),
                    meanings: cacheStats.meaningFiles,
                    backgrounds: cacheStats.backgroundFiles,
                  })}
                </div>
              </div>
              <div className="flex flex-none items-center gap-2">
                <button type="button" className={smallBtn} onClick={() => void clearCache('cache')}>
                  {t('aiLyrics.clearTemp')}
                </button>
                <button type="button" className={smallBtn} onClick={() => void clearCache('all')}>
                  {t('aiLyrics.clearAll')}
                </button>
              </div>
            </div>

            <div className={`${row} flex-col items-stretch gap-2`}>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  className="type-body-emphasized text-key hover:underline"
                  onClick={() => setShowDiagnostics((v) => !v)}
                >
                  {showDiagnostics ? t('aiLyrics.hideDiag') : t('aiLyrics.showDiag')}
                </button>
                {showDiagnostics && (
                  <div className="flex items-center gap-2">
                    <button type="button" className={smallBtn} onClick={() => void refreshDiagnostics()}>
                      {t('aiLyrics.refresh')}
                    </button>
                    <button
                      type="button"
                      className={smallBtn}
                      onClick={() => void api.clearDiagnostics().then(refreshDiagnostics)}
                    >
                      {t('aiLyrics.clearLog')}
                    </button>
                  </div>
                )}
              </div>

              {showDiagnostics && (
                <div className="max-h-48 overflow-y-auto rounded-[10px] bg-black/20 p-2.5 font-mono text-[11px] text-secondary">
                  {diagnostics.length === 0 ? (
                    <p>{t('aiLyrics.noDiag')}</p>
                  ) : (
                    diagnostics.map((entry, idx) => (
                      <div key={`${entry.at}-${idx}`} className="border-b border-white/5 py-1 last:border-b-0">
                        <span className="text-primary">{entry.purpose}</span> · {entry.model} ·{' '}
                        <span className={entry.failure ? 'text-red' : 'text-green'}>
                          {entry.failure ?? 'OK'}
                        </span>
                        {entry.httpCode ? ` (${entry.httpCode})` : ''} · {entry.elapsedMs}ms
                        {entry.inputTokens !== null ? ` · ${entry.inputTokens}/${entry.outputTokens ?? 0} tok` : ''}
                        {entry.detail ? ` — ${entry.detail}` : ''}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
