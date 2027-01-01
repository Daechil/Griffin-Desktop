import { useCallback, useEffect, useState } from 'react';
import {
  validateAiApiKey,
  type AiApiKeyValidationError,
  type AiProviderId,
} from '@bitchord/shared/griffin/aiKey';
import { LiquidSwitch } from '@/components/LiquidSwitch';
import { desktop } from '@/desktop';
import { refreshAiKeys } from '@/griffin/guide/aiKeys';
import { useGuide } from '@/griffin/guide/guideStore';
import { useT, type I18nKey } from '@/i18n';
import { activeAiModel, useGriffinTranslationSettings } from './translationSettings';
import {
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  GEMINI_35_FLASH_LITE,
  GEMINI_4_NEON,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  type ClaudeCacheStats,
  type ClaudeDiagnosticsEntry,
  type ClaudeModelId,
  type ClaudeStatus,
  type ClaudeUsageSnapshot,
  type DualAiStatus,
  type GeminiModelId,
  type PronunciationMode,
  type ProviderKeyStatus,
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

const GEMINI_MODEL_NAMES: Record<GeminiModelId, string> = {
  [GEMINI_35_FLASH_LITE]: 'Gemini 3.5 Flash-Lite',
  [GEMINI_FLASH_LITE]: 'Gemini 2.5 Flash-Lite',
  [GEMINI_HELIUM]: 'Gemini Helium',
  [GEMINI_4_NEON]: 'Gemini Neon',
};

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

function toProviderStatus(status: ClaudeStatus | ProviderKeyStatus | null): ProviderKeyStatus | null {
  if (!status) return null;
  return {
    hasKey: status.hasKey,
    keyRejected: status.keyRejected,
    modelGone: status.modelGone,
    persistError: status.persistError,
    keyTail: 'keyTail' in status ? (status.keyTail ?? null) : null,
    modelGoneModels: 'modelGoneModels' in status ? status.modelGoneModels : undefined,
  };
}

/**
 * AI Lyrics settings section (single-choice Claude or Gemini) mounted inside `LyricsSettings.tsx`.
 * Strictly never displays or fetches raw stored API keys.
 */
export function ClaudeSettingsSection() {
  const t = useT();
  const settings = useGriffinTranslationSettings();
  const api = desktop?.griffinClaude;
  const provider: AiProviderId = settings.aiProvider;
  const isGemini = provider === 'gemini';
  const selectedModel = activeAiModel(settings);

  const [dualStatus, setDualStatus] = useState<Partial<Record<AiProviderId, ProviderKeyStatus>>>({});
  const [usage, setUsage] = useState<ClaudeUsageSnapshot | null>(null);
  const [cacheStats, setCacheStats] = useState<ClaudeCacheStats | null>(null);
  const [diagnostics, setDiagnostics] = useState<ClaudeDiagnosticsEntry[]>([]);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const [keyInput, setKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyValidationError, setKeyValidationError] = useState<AiApiKeyValidationError | null>(null);
  const [limitInput, setLimitInput] = useState('5');

  const status: ProviderKeyStatus | null = dualStatus[provider] ?? null;

  const fetchStatuses = useCallback(async () => {
    if (!api) return;
    if (api.getDualStatus) {
      const dual: DualAiStatus = await api.getDualStatus();
      setDualStatus({ claude: dual.claude, gemini: dual.gemini });
      return;
    }
    const single =
      provider === 'claude' ? await api.getStatus() : await api.getStatus('gemini', settings.geminiModel);
    const normalized = toProviderStatus(single);
    if (normalized) {
      setDualStatus((prev) => ({ ...prev, [provider]: normalized }));
    }
  }, [api, provider, settings.geminiModel]);

  const refresh = useCallback(async () => {
    if (!api) return;
    const [, u, c] = await Promise.all([fetchStatuses(), api.getUsage(), api.getCacheStats()]);
    setUsage(u);
    setCacheStats(c);
    if (u) setLimitInput(String(u.monthlyLimitUsd));
  }, [api, fetchStatuses]);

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

  const switchProvider = (next: AiProviderId) => {
    if (next === provider) return;
    setKeyInput('');
    setKeyValidationError(null);
    settings.setAiProvider(next);
  };

  const applyReturnedStatus = (targetProvider: AiProviderId, next: ClaudeStatus | null | undefined) => {
    const normalized = toProviderStatus(next ?? null);
    if (!normalized) return;
    setDualStatus((prev) => ({ ...prev, [targetProvider]: normalized }));
  };

  const saveApiKey = async () => {
    const raw = keyInput.trim();
    if (!api || !raw) return;
    setKeyBusy(true);
    setKeyValidationError(null);
    // Clear raw key from React state immediately so failed saves never leave secret text in memory/DOM state.
    setKeyInput('');
    const validation = validateAiApiKey(provider, raw);
    if (!validation.ok) {
      setKeyValidationError(validation.error);
      setKeyBusy(false);
      return;
    }
    try {
      const res =
        provider === 'claude'
          ? await api.setApiKey(validation.key)
          : await api.setApiKey(validation.key, 'gemini');
      if (res && res.status) {
        applyReturnedStatus(provider, res.status);
      }
      if (res?.ok) {
        useGuide.getState().keySaved();
        void refreshAiKeys();
      }
      if (res?.ok && api.getDualStatus) {
        await fetchStatuses();
      }
      if (!res || !res.ok) {
        if (
          res?.error === 'too_long' ||
          res?.error === 'invalid_prefix' ||
          res?.error === 'empty_or_invalid' ||
          res?.error === 'wrong_provider_gemini' ||
          res?.error === 'wrong_provider_claude'
        ) {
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
      const next = provider === 'claude' ? await api.clearApiKey() : await api.clearApiKey('gemini');
      applyReturnedStatus(provider, next);
      if (api.getDualStatus) {
        await fetchStatuses();
      }
    } finally {
      setKeyBusy(false);
    }
  };

  const retryRejectedKey = async () => {
    if (!api) return;
    const next =
      provider === 'claude' ? await api.clearKeyRejection() : await api.clearKeyRejection('gemini');
    applyReturnedStatus(provider, next);
  };

  const toggleGeminiFreeTier = async (nextFree: boolean) => {
    settings.setGeminiFreeTier(nextFree);
    if (api?.setGeminiFreeTier) {
      const nextUsage = await api.setGeminiFreeTier(nextFree);
      if (nextUsage) setUsage(nextUsage);
    }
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
    // P1-05: Reset ONLY the currently selected provider's usage ledger.
    const next = await api.resetUsage(provider);
    if (next) setUsage(next);
  };

  const clearCache = async (scope: 'cache' | 'all') => {
    if (!api) return;
    await api.clearCache(scope);
    const next = await api.getCacheStats();
    setCacheStats(next);
  };

  const effectiveGeminiFree = usage?.geminiFreeTier ?? settings.geminiFreeTier;
  // Only 2.5 Flash-Lite offers Google Search on the free tier.
  const isFreeSearchUnavailable = isGemini && effectiveGeminiFree && settings.geminiModel !== GEMINI_FLASH_LITE;
  const geminiModelName = GEMINI_MODEL_NAMES[settings.geminiModel];
  const activeEstimatedUsd = isGemini ? (usage?.geminiEstimatedUsd ?? 0) : (usage?.estimatedUsd ?? 0);
  const activeOverBudget = isGemini ? Boolean(usage?.geminiOverBudget) : Boolean(usage?.overBudget);
  const preservedGeminiPaidUsd = usage?.geminiPaidUsd ?? 0;
  const usagePercent =
    usage && usage.monthlyLimitUsd > 0
      ? Math.min(100, Math.round((activeEstimatedUsd / usage.monthlyLimitUsd) * 100))
      : 0;

  // P2-04: Show model-gone notice ONLY for the currently selected model ID.
  const currentModelGone = status
    ? status.modelGoneModels !== undefined
      ? status.modelGoneModels.includes(selectedModel)
      : status.modelGone
    : false;

  const statusText = (() => {
    if (currentModelGone) return t('aiLyrics.statusModelGone');
    if (status?.keyRejected) return t('aiLyrics.statusKeyRejected');
    if (status?.hasKey) {
      return status.keyTail ? t('aiLyrics.statusSavedTail', { tail: status.keyTail }) : t('aiLyrics.statusSaved');
    }
    return t('aiLyrics.statusNotSet');
  })();

  const validationErrorMessage = (() => {
    if (!keyValidationError) return null;
    switch (keyValidationError) {
      case 'wrong_provider_gemini':
        return t('aiLyrics.keyWrongProviderGemini');
      case 'wrong_provider_claude':
        return t('aiLyrics.keyWrongProviderClaude');
      case 'too_long':
        return isGemini ? t('aiLyrics.geminiKeyTooLong') : t('aiLyrics.keyTooLong');
      case 'invalid_prefix':
        return isGemini ? t('aiLyrics.geminiKeyInvalidPrefix') : t('aiLyrics.keyInvalidPrefix');
      default:
        return t('aiLyrics.keyInvalidChars');
    }
  })();

  const persistErrorMessage = (() => {
    const raw = status?.persistError;
    if (!raw) return null;
    if (raw.includes('Failed to read API key store')) {
      return t('aiLyrics.persistStoreReadFailed');
    }
    if (raw.includes('OS secure storage unavailable')) {
      return isGemini ? t('aiLyrics.geminiPersistUnavailable') : t('aiLyrics.persistUnavailable');
    }
    if (raw.includes('Failed to encrypt')) {
      return isGemini ? t('aiLyrics.geminiPersistEncryptFailed') : t('aiLyrics.persistEncryptFailed');
    }
    if (raw.includes('Failed to delete')) {
      return isGemini ? t('aiLyrics.geminiPersistDeleteFailed') : t('aiLyrics.persistDeleteFailed');
    }
    if (raw.includes('Failed to write')) {
      return isGemini ? t('aiLyrics.geminiPersistWriteFailed') : t('aiLyrics.persistWriteFailed');
    }
    return raw;
  })();

  return (
    <div data-claude-settings-section="" data-ai-provider={provider}>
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

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">{t('aiLyrics.providerTitle')}</div>
            <div className="type-callout text-secondary">{t('aiLyrics.providerDetail')}</div>
          </div>
          <div
            role="radiogroup"
            aria-label={t('aiLyrics.providerAria')}
            className="flex flex-none items-center rounded-pill bg-quaternary p-0.5"
          >
            {(['claude', 'gemini'] as const).map((id) => {
              const selected = provider === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`rounded-pill px-3 py-1 type-callout-emphasized transition-colors ${
                    selected ? 'bg-key-bg text-white' : 'text-secondary hover:text-primary'
                  }`}
                  onClick={() => switchProvider(id)}
                >
                  {id === 'claude' ? t('aiLyrics.providerClaude') : t('aiLyrics.providerGemini')}
                </button>
              );
            })}
          </div>
        </div>

        {api && (
          <div className={`${row} flex-col items-stretch gap-2.5`}>
            <div className="flex items-center justify-between gap-2">
              <span className="type-body-emphasized">
                {isGemini ? t('aiLyrics.geminiApiKeyTitle') : t('aiLyrics.apiKeyTitle')}
              </span>
              <span className="type-callout text-secondary">{statusText}</span>
            </div>
            <button type="button" className={`${smallBtn} self-start`} onClick={() => useGuide.getState().openKeyGuide(provider)}>
              {t('aiChoice.howToKey')}
            </button>
            <div className="flex items-center gap-2">
              <input
                type="password"
                autoComplete="off"
                className={inputClass}
                aria-label={isGemini ? t('aiLyrics.geminiApiKeyAria') : t('aiLyrics.apiKeyAria')}
                placeholder={
                  status?.hasKey
                    ? isGemini
                      ? t('aiLyrics.geminiKeyPlaceholderReplace')
                      : t('aiLyrics.keyPlaceholderReplace')
                    : isGemini
                      ? 'AQ.... / AIza...'
                      : 'sk-ant-...'
                }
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
                  {t('common.delete')}
                </button>
              )}
            </div>
            {validationErrorMessage && <p className="type-callout text-red">{validationErrorMessage}</p>}
            {status?.keyRejected && (
              <div className="flex items-center justify-between gap-2 rounded-[10px] bg-red/15 px-3 py-2 type-callout text-red">
                <span>{isGemini ? t('aiLyrics.geminiKeyRejectedNote') : t('aiLyrics.keyRejectedNote')}</span>
                <button type="button" className="font-semibold underline" onClick={() => void retryRejectedKey()}>
                  {t('common.retry')}
                </button>
              </div>
            )}
            {persistErrorMessage && (
              <div className="flex items-center justify-between gap-2 type-callout text-red">
                <p>{persistErrorMessage}</p>
                {status?.persistError?.includes('Failed to delete') && status.hasKey && (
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

        {isGemini ? (
          <>
            <div className={`${row} flex-col items-stretch gap-1.5`}>
              <div className="flex items-center justify-between gap-4">
                <span className="type-body-emphasized">{t('aiLyrics.geminiModelTitle')}</span>
                <select
                  className={selectClass}
                  aria-label={t('aiLyrics.geminiModelAria')}
                  value={settings.geminiModel}
                  onChange={(e) => settings.setGeminiModel(e.currentTarget.value as GeminiModelId)}
                >
                  <option value={GEMINI_35_FLASH_LITE}>{t('aiLyrics.modelGeminiFlash')}</option>
                  <option value={GEMINI_FLASH_LITE}>{t('aiLyrics.modelGeminiFlashLite')}</option>
                  <option value={GEMINI_HELIUM}>{t('aiLyrics.modelGeminiHelium')}</option>
                  <option value={GEMINI_4_NEON} disabled={settings.geminiFreeTier}>
                    {t('aiLyrics.modelGeminiNeon')}
                  </option>
                </select>
              </div>
              {settings.geminiModel === GEMINI_FLASH_LITE && (
                <p className="type-callout text-secondary">{t('aiLyrics.geminiModelLiteNote')}</p>
              )}
              {settings.geminiModel === GEMINI_HELIUM && (
                <p className="type-callout text-secondary">{t('aiLyrics.geminiModelHeliumNote')}</p>
              )}
              {settings.geminiModel === GEMINI_4_NEON && (
                <p className="type-callout text-secondary">{t('aiLyrics.geminiModelNeonNote')}</p>
              )}
              {settings.geminiFreeTier && (
                <p className="type-callout text-secondary" data-gemini-neon-paid-note="">
                  {t('aiLyrics.geminiNeonPaidOnlyNote')}
                </p>
              )}
            </div>

            <div className={row}>
              <div className="min-w-0 flex-1">
                <div className="type-body-emphasized">{t('aiLyrics.geminiFreeTierTitle')}</div>
                <div className="type-callout text-secondary">{t('aiLyrics.geminiFreeTierDetail')}</div>
              </div>
              <LiquidSwitch checked={effectiveGeminiFree} onChange={(on) => void toggleGeminiFreeTier(on)} />
            </div>
          </>
        ) : (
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
        )}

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
            <option value="claude">
              {isGemini ? t('aiLyrics.pronunciationGemini') : t('aiLyrics.pronunciationClaude')}
            </option>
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
            {isFreeSearchUnavailable && (
              <div className="mt-1 type-callout text-secondary" data-gemini-free-search-note="">
                {t('aiLyrics.geminiFreeSearchUnavailable', { model: geminiModelName })}
              </div>
            )}
          </div>
          <LiquidSwitch checked={settings.songBackground} onChange={settings.setSongBackground} />
        </div>

        {!isGemini && (
          <>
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
          </>
        )}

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
          <h3 className={section}>
            {isGemini ? t('aiLyrics.geminiUsageTitle') : t('aiLyrics.monthlyUsageTitle')}
          </h3>
          <div className={group}>
            {isGemini && effectiveGeminiFree ? (
              <div className={`${row} flex-col items-stretch gap-2`}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="type-body-emphasized">
                    {t('aiLyrics.geminiFreeSummary', { count: usage.geminiRequestsToday ?? 0 })}
                  </span>
                  <span className="type-callout text-secondary">
                    {t('aiLyrics.tokenCounts', {
                      input: (usage.geminiInputTokens ?? 0).toLocaleString(),
                      output: (usage.geminiOutputTokens ?? 0).toLocaleString(),
                    })}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <p className="type-callout text-secondary">
                    {t('aiLyrics.geminiFreeDay', {
                      day: usage.geminiDay ?? usage.month,
                      searches: usage.geminiSearchesThisMonth ?? 0,
                    })}
                  </p>
                  <button type="button" className={smallBtn} onClick={() => void resetMonth()}>
                    {t('common.reset')}
                  </button>
                </div>
                <p className="type-callout text-secondary">{t('aiLyrics.geminiRpdObservedNote')}</p>
                {preservedGeminiPaidUsd > 0 && (
                  <p className="type-callout text-secondary">
                    {t('aiLyrics.geminiPaidPreserved', { amount: formatUsd(preservedGeminiPaidUsd) })}
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className={`${row} flex-col items-stretch gap-2.5`}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="type-body-emphasized">
                      {usage.month}: {formatUsd(activeEstimatedUsd)}
                      {usage.monthlyLimitUsd > 0 ? ` / ${formatUsd(usage.monthlyLimitUsd)}` : t('aiLyrics.unlimited')}
                    </span>
                    <span className="type-callout text-secondary">
                      {t('aiLyrics.tokenCounts', {
                        input: (isGemini
                          ? (usage.geminiPaidInputTokens ?? usage.geminiInputTokens ?? 0)
                          : usage.inputTokens
                        ).toLocaleString(),
                        output: (isGemini
                          ? (usage.geminiPaidOutputTokens ?? usage.geminiOutputTokens ?? 0)
                          : usage.outputTokens
                        ).toLocaleString(),
                      })}
                    </span>
                  </div>
                  {usage.monthlyLimitUsd > 0 && (
                    <div className="h-2 w-full overflow-hidden rounded-full bg-quaternary">
                      <div
                        className={`h-full transition-[width] duration-200 ${activeOverBudget ? 'bg-red' : 'bg-key-bg'}`}
                        style={{ width: `${usagePercent}%` }}
                      />
                    </div>
                  )}
                  {isGemini && (
                    <p className="type-callout text-secondary">
                      {settings.geminiModel === GEMINI_FLASH_LITE
                        ? t('aiLyrics.geminiSearchPricingNote25')
                        : t('aiLyrics.geminiSearchPricingNote35', { model: geminiModelName })}
                    </p>
                  )}
                  {!isGemini && usage.previousMonthUsd !== null && (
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
              </>
            )}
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
                        <span className="text-primary">{entry.purpose}</span> · {entry.model}
                        {entry.modelVersion && entry.modelVersion !== entry.model ? ` (${entry.modelVersion})` : ''} ·{' '}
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
