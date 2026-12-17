import { useCallback, useEffect, useState } from 'react';
import { LiquidSwitch } from '@/components/LiquidSwitch';
import { desktop } from '@/desktop';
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

const LANGUAGE_OPTIONS = [
  { value: '', label: 'Follow app language' },
  { value: 'ko', label: 'Korean (ko)' },
  { value: 'en', label: 'English (en)' },
  { value: 'ja', label: 'Japanese (ja)' },
  { value: 'zh-CN', label: 'Chinese Simplified (zh-CN)' },
  { value: 'zh-TW', label: 'Chinese Traditional (zh-TW)' },
  { value: 'es', label: 'Spanish (es)' },
  { value: 'fr', label: 'French (fr)' },
  { value: 'de', label: 'German (de)' },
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
  const settings = useGriffinTranslationSettings();
  const api = desktop?.griffinClaude;

  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [usage, setUsage] = useState<ClaudeUsageSnapshot | null>(null);
  const [cacheStats, setCacheStats] = useState<ClaudeCacheStats | null>(null);
  const [diagnostics, setDiagnostics] = useState<ClaudeDiagnosticsEntry[]>([]);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const [keyInput, setKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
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
    if (!api || !keyInput.trim()) return;
    setKeyBusy(true);
    try {
      const res = await api.setApiKey(keyInput.trim());
      setStatus(res.status);
      if (res.ok) setKeyInput('');
    } finally {
      setKeyBusy(false);
    }
  };

  const clearApiKey = async () => {
    if (!api) return;
    setKeyBusy(true);
    try {
      const next = await api.clearApiKey();
      setStatus(next);
      setKeyInput('');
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
      <h3 className={section}>AI Lyrics &amp; Translation</h3>
      <p className={note}>
        Translate lyrics, show Hangul/romaji readings, add Japanese furigana, and inspect song meanings.
        Claude API keys stay encrypted in OS secure storage and never leave the desktop process.
      </p>

      <div className={group}>
        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">Use Claude for lyrics</div>
            <div className="type-callout text-secondary">
              Falls back automatically to Google Translate when off, over budget, or unavailable.
            </div>
          </div>
          <LiquidSwitch checked={settings.claudeEnabled} onChange={settings.setClaudeEnabled} />
        </div>

        {api && (
          <div className={`${row} flex-col items-stretch gap-2.5`}>
            <div className="flex items-center justify-between gap-2">
              <span className="type-body-emphasized">Anthropic API Key</span>
              <span className="type-callout text-secondary">
                {status?.modelGone
                  ? 'Model retired · update app'
                  : status?.keyRejected
                    ? 'Key rejected'
                    : status?.hasKey
                      ? 'Encrypted & saved'
                      : 'Not set'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="password"
                autoComplete="off"
                className={inputClass}
                aria-label="Anthropic API key"
                placeholder={status?.hasKey ? 'Enter new sk-ant-... key to replace' : 'sk-ant-...'}
                value={keyInput}
                onChange={(e) => setKeyInput(e.currentTarget.value)}
              />
              <button
                type="button"
                className={primaryBtn}
                disabled={keyBusy || !keyInput.trim()}
                onClick={() => void saveApiKey()}
              >
                Save
              </button>
              {status?.hasKey && (
                <button
                  type="button"
                  className={smallBtn}
                  disabled={keyBusy}
                  onClick={() => void clearApiKey()}
                >
                  Clear
                </button>
              )}
            </div>
            {status?.keyRejected && (
              <div className="flex items-center justify-between gap-2 rounded-[10px] bg-red/15 px-3 py-2 type-callout text-red">
                <span>Anthropic rejected this key or its credit balance is empty.</span>
                <button type="button" className="font-semibold underline" onClick={() => void retryRejectedKey()}>
                  Try again
                </button>
              </div>
            )}
            {status?.persistError && (
              <p className="type-callout text-red">{status.persistError}</p>
            )}
          </div>
        )}

        <div className={row}>
          <span className="type-body-emphasized">Claude Model</span>
          <select
            className={selectClass}
            aria-label="Claude model"
            value={settings.claudeModel}
            onChange={(e) => settings.setClaudeModel(e.currentTarget.value as ClaudeModelId)}
          >
            <option value={CLAUDE_HAIKU}>Claude Haiku 5.5 (Fast &amp; low cost)</option>
            <option value={CLAUDE_SONNET}>Claude Sonnet 5.5 (Higher quality)</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">Target Language</span>
          <select
            className={selectClass}
            aria-label="Translation target language"
            value={settings.translationLanguage}
            onChange={(e) => settings.setTranslationLanguage(e.currentTarget.value)}
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">Speech Register</span>
          <select
            className={selectClass}
            aria-label="Translation speech register"
            value={settings.translationSpeech}
            onChange={(e) => settings.setTranslationSpeech(e.currentTarget.value as TranslationSpeech)}
          >
            <option value="auto">Auto</option>
            <option value="casual">Casual</option>
            <option value="polite">Polite</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">Translation Style</span>
          <select
            className={selectClass}
            aria-label="Translation mode"
            value={settings.translationMode}
            onChange={(e) => settings.setTranslationMode(e.currentTarget.value as TranslationMode)}
          >
            <option value="natural">Natural (lyric feel)</option>
            <option value="literal">Literal (word-faithful)</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">Pronunciation Mode</span>
          <select
            className={selectClass}
            aria-label="Pronunciation mode"
            value={settings.pronunciationMode}
            onChange={(e) => settings.setPronunciationMode(e.currentTarget.value as PronunciationMode)}
          >
            <option value="free">Free Hangul (offline)</option>
            <option value="claude">Claude (sing-along)</option>
            <option value="romaji">Romaji (Latin)</option>
          </select>
        </div>

        <div className={row}>
          <span className="type-body-emphasized">Sub-line Size</span>
          <select
            className={selectClass}
            aria-label="Sub-line size"
            value={String(settings.subLineSize)}
            onChange={(e) => settings.setSubLineSize(Number(e.currentTarget.value) as SubLineSize)}
          >
            <option value="0">Compact</option>
            <option value="1">Normal</option>
            <option value="2">Large</option>
          </select>
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">Auto-translate foreign songs</div>
            <div className="type-callout text-secondary">Automatically skips songs already in your script.</div>
          </div>
          <LiquidSwitch checked={settings.autoTranslate} onChange={settings.setAutoTranslate} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">Hangul furigana over kanji</div>
            <div className="type-callout text-secondary">Off uses standard hiragana furigana.</div>
          </div>
          <LiquidSwitch checked={settings.furiganaHangul} onChange={settings.setFuriganaHangul} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">Research song background</div>
            <div className="type-callout text-secondary">Uses web search (wikis first) for puns and context.</div>
          </div>
          <LiquidSwitch checked={settings.songBackground} onChange={settings.setSongBackground} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">Widen web search on miss</div>
            <div className="type-callout text-secondary">Search the broader web once if song wikis have nothing.</div>
          </div>
          <LiquidSwitch checked={settings.widenWhenMissing} onChange={settings.setWidenWhenMissing} />
        </div>

        <div className={row}>
          <div className="min-w-0 flex-1">
            <div className="type-body-emphasized">Sonnet stand-in on Haiku refusal</div>
            <div className="type-callout text-secondary">Retry once with Sonnet before falling back to Google.</div>
          </div>
          <LiquidSwitch checked={settings.sonnetStandIn} onChange={settings.setSonnetStandIn} />
        </div>

        <div className={`${row} flex-col items-stretch gap-2`}>
          <label className="type-body-emphasized" htmlFor="griffin-listener-instructions">
            Listener Instructions
          </label>
          <textarea
            id="griffin-listener-instructions"
            rows={2}
            className={`${inputClass} resize-none`}
            placeholder="Optional guidance for Claude (e.g. keep character names untranslated)"
            value={settings.listenerInstructions}
            onChange={(e) => settings.setListenerInstructions(e.currentTarget.value)}
          />
        </div>
      </div>

      {api && usage && (
        <>
          <h3 className={section}>Monthly Claude Usage</h3>
          <div className={group}>
            <div className={`${row} flex-col items-stretch gap-2.5`}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="type-body-emphasized">
                  {usage.month}: {formatUsd(usage.estimatedUsd)}
                  {usage.monthlyLimitUsd > 0 ? ` / ${formatUsd(usage.monthlyLimitUsd)}` : ' (Unlimited)'}
                </span>
                <span className="type-callout text-secondary">
                  {usage.inputTokens.toLocaleString()} in · {usage.outputTokens.toLocaleString()} out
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
                  Previous month: {formatUsd(usage.previousMonthUsd)}
                </p>
              )}
            </div>

            <div className={row}>
              <div className="flex items-center gap-2">
                <span className="type-body-emphasized">Monthly Limit (USD)</span>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  aria-label="Monthly USD budget limit"
                  className="w-24 rounded-[10px] border-0 bg-quaternary px-2.5 py-1 type-callout text-primary outline-none"
                  value={limitInput}
                  onChange={(e) => setLimitInput(e.currentTarget.value)}
                />
              </div>
              <div className="flex items-center gap-2">
                <button type="button" className={smallBtn} onClick={() => void saveLimit()}>
                  Save Limit
                </button>
                <button type="button" className={smallBtn} onClick={() => void resetMonth()}>
                  Reset
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {api && cacheStats && (
        <>
          <h3 className={section}>Lyrics Cache &amp; Diagnostics</h3>
          <div className={group}>
            <div className={row}>
              <div className="min-w-0 flex-1">
                <div className="type-body-emphasized">Stored AI Lyrics</div>
                <div className="type-callout text-secondary">
                  Kept: {cacheStats.keptFiles} ({formatBytes(cacheStats.keptBytes)}) · Meanings:{' '}
                  {cacheStats.meaningFiles} · Backgrounds: {cacheStats.backgroundFiles}
                </div>
              </div>
              <div className="flex flex-none items-center gap-2">
                <button type="button" className={smallBtn} onClick={() => void clearCache('cache')}>
                  Clear Temp
                </button>
                <button type="button" className={smallBtn} onClick={() => void clearCache('all')}>
                  Clear All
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
                  {showDiagnostics ? 'Hide Diagnostics Log' : 'Show Diagnostics Log'}
                </button>
                {showDiagnostics && (
                  <div className="flex items-center gap-2">
                    <button type="button" className={smallBtn} onClick={() => void refreshDiagnostics()}>
                      Refresh
                    </button>
                    <button
                      type="button"
                      className={smallBtn}
                      onClick={() => void api.clearDiagnostics().then(refreshDiagnostics)}
                    >
                      Clear Log
                    </button>
                  </div>
                )}
              </div>

              {showDiagnostics && (
                <div className="max-h-48 overflow-y-auto rounded-[10px] bg-black/20 p-2.5 font-mono text-[11px] text-secondary">
                  {diagnostics.length === 0 ? (
                    <p>No Claude requests recorded yet.</p>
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
