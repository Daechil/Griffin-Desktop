import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { AiProviderId } from '@bitchord/shared/griffin/aiKey';
import { DialogButton, dialogField } from '@/components/Dialog';
import { desktop } from '@/desktop';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { useT, type I18nKey } from '@/i18n';
import { settingsUi } from '@/pages/settingsStyles';
import { refreshAiKeys, removeAiKey, saveAiKey, useAiKeys, type SaveResult } from './aiKeys';
import { useGuide } from './guideStore';

const ORDER: AiProviderId[] = ['gemini', 'claude'];
const other = (id: AiProviderId): AiProviderId => (id === 'gemini' ? 'claude' : 'gemini');

const TEXT: Record<
  AiProviderId,
  Record<'name' | 'intro' | 'keyLabel' | 'saved' | 'format' | 'looksOther' | 'switchOther' | 'deleteFailed', I18nKey> & { placeholder: string }
> = {
  gemini: {
    name: 'aiChoice.geminiName',
    intro: 'aiChoice.geminiIntro',
    keyLabel: 'aiLyrics.geminiApiKeyAria',
    saved: 'aiChoice.savedGemini',
    format: 'aiChoice.formatGemini',
    looksOther: 'aiChoice.looksClaude',
    switchOther: 'aiChoice.switchClaude',
    deleteFailed: 'aiLyrics.geminiPersistDeleteFailed',
    placeholder: 'AQ.... / AIza...',
  },
  claude: {
    name: 'aiChoice.claudeName',
    intro: 'aiChoice.claudeIntro',
    keyLabel: 'aiLyrics.apiKeyAria',
    saved: 'aiChoice.savedClaude',
    format: 'aiChoice.formatClaude',
    looksOther: 'aiChoice.looksGemini',
    switchOther: 'aiChoice.switchGemini',
    deleteFailed: 'aiLyrics.persistDeleteFailed',
    placeholder: 'sk-ant-...',
  },
};

/**
 * Gemini or Claude, and the key for it: the guide's third page, and what the
 * lyrics tip opens. Opening a card changes nothing; only Save does. What is
 * typed lives in this component alone and is dropped when a card closes.
 */
export function AiChooser() {
  const keys = useAiKeys();
  const active = useGriffinTranslationSettings((s) => s.aiProvider);
  // Undefined until someone picks: then the card whose key is saved is the one open.
  const [picked, setPicked] = useState<AiProviderId | null>();
  const [carried, setCarried] = useState('');
  useEffect(() => void refreshAiKeys(), []);

  const saved = keys[active] ? active : (ORDER.find((id) => keys[id]) ?? null);
  const open = picked === undefined ? saved : picked;
  const show = (id: AiProviderId | null, key = '') => {
    setCarried(key);
    setPicked(id);
  };

  return (
    <div className="flex flex-col gap-2.5">
      {ORDER.map((id) => (
        <AiCard
          key={id}
          id={id}
          open={open === id}
          carried={carried}
          onToggle={() => show(open === id ? null : id)}
          onSettled={() => show(id)}
          onSwitch={(key) => show(other(id), key)}
        />
      ))}
    </div>
  );
}

function AiCard({
  id,
  open,
  carried,
  onToggle,
  onSettled,
  onSwitch,
}: {
  id: AiProviderId;
  open: boolean;
  carried: string;
  onToggle: () => void;
  /** A key was saved or deleted here: this card stays open. */
  onSettled: () => void;
  onSwitch: (key: string) => void;
}) {
  const t = useT();
  const region = useId();
  const hasKey = useAiKeys((s) => s[id]);
  const inUse = useGriffinTranslationSettings((s) => s.claudeEnabled && s.aiProvider === id) && hasKey;
  const text = TEXT[id];
  return (
    <section data-ai-card={id} className={`rounded-[14px] bg-quinary ring-1 ${open ? 'ring-key/60' : 'ring-white/10'}`}>
      <button
        type="button"
        className="flex w-full items-center gap-3 rounded-[14px] px-4 py-3 text-start hover:bg-white/5"
        aria-expanded={open}
        aria-controls={region}
        onClick={onToggle}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-2 type-body-emphasized">
            {t(text.name)}
            {hasKey && <Check size={15} className="text-green" aria-label={t('aiChoice.hasKey')} />}
            {inUse && <span className="rounded-pill bg-key-bg px-2 py-0.5 type-footnote text-white">{t('aiChoice.inUse')}</span>}
          </span>
          <span className="type-callout text-secondary">{t(text.intro)}</span>
        </span>
        <ChevronDown size={18} aria-hidden="true" className={`flex-none text-secondary transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div id={region} className="border-t-[0.5px] border-divider px-4 py-3">
          <AiKey id={id} carried={carried} onSettled={onSettled} onSwitch={onSwitch} />
        </div>
      )}
    </section>
  );
}

function AiKey({ id, carried, onSettled, onSwitch }: { id: AiProviderId; carried: string; onSettled: () => void; onSwitch: (key: string) => void }) {
  const t = useT();
  const field = useId();
  const text = TEXT[id];
  const hasKey = useAiKeys((s) => s[id]);
  const { aiProvider, claudeEnabled, geminiFreeTier, setAiProvider, setClaudeEnabled } = useGriffinTranslationSettings();
  const openKeyGuide = useGuide((s) => s.openKeyGuide);
  const [draft, setDraft] = useState(carried);
  const [free, setFree] = useState(geminiFreeTier);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SaveResult | 'delete_failed' | null>(null);

  const save = async () => {
    if (busy || !draft.trim()) return;
    setBusy(true);
    const next = await saveAiKey(id, draft, free);
    setBusy(false);
    setResult(next);
    // Kept only when it may still be moved to the other card.
    if (next !== 'other_provider') setDraft('');
    if (next === 'saved') {
      setChanging(false);
      onSettled();
    }
  };

  const remove = async () => {
    setBusy(true);
    const gone = await removeAiKey(id);
    setBusy(false);
    setResult(gone ? null : 'delete_failed');
    onSettled();
  };

  const howTo = <DialogButton onClick={() => openKeyGuide(id)}>{t('aiChoice.howToKey')}</DialogButton>;

  if (hasKey && !changing) {
    const inUse = aiProvider === id;
    return (
      <div className="flex flex-col gap-3">
        <p role="status" className="flex items-center gap-1.5 type-body">
          <Check size={16} className="text-green" aria-hidden="true" />
          {t(result === 'saved' ? text.saved : 'aiChoice.hasKey')}
        </p>
        {inUse && claudeEnabled && <AfterKey limited={id === 'claude' || !geminiFreeTier} />}
        {result === 'delete_failed' && <Problem>{t(text.deleteFailed)}</Problem>}
        <div className="flex flex-wrap gap-2">
          {!inUse ? (
            <DialogButton tone="primary" onClick={() => setAiProvider(id)}>
              {t('aiChoice.useThis')}
            </DialogButton>
          ) : (
            !claudeEnabled && (
              <DialogButton tone="primary" onClick={() => setClaudeEnabled(true)}>
                {t('aiChoice.turnOn')}
              </DialogButton>
            )
          )}
          <DialogButton
            onClick={() => {
              setResult(null);
              setChanging(true);
            }}
          >
            {t('aiChoice.changeKey')}
          </DialogButton>
          {howTo}
          <DialogButton disabled={busy} onClick={() => void remove()}>
            {t('common.delete')}
          </DialogButton>
        </div>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {id === 'gemini' && (
        <div role="radiogroup" aria-label={t(text.name)} className="flex flex-col gap-2">
          {([true, false] as const).map((value) => (
            <label key={String(value)} className="flex cursor-pointer items-start gap-2.5">
              <input
                type="radio"
                name={`${field}-tier`}
                className="mt-1 size-4 flex-none accent-key"
                checked={free === value}
                onChange={() => setFree(value)}
              />
              <span className="flex flex-col">
                <span className="type-body">{t(value ? 'aiChoice.free' : 'aiChoice.paid')}</span>
                <span className="type-callout text-secondary">{t(value ? 'aiChoice.freeDetail' : 'aiChoice.paidDetail')}</span>
              </span>
            </label>
          ))}
        </div>
      )}
      <label htmlFor={field} className="-mb-1.5 type-callout-emphasized">
        {t(text.keyLabel)}
      </label>
      <input
        id={field}
        type="password"
        autoComplete="off"
        spellCheck={false}
        className={dialogField}
        placeholder={text.placeholder}
        value={draft}
        aria-invalid={result !== null && result !== 'saved'}
        onChange={(e) => {
          setResult(null);
          setDraft(e.currentTarget.value);
        }}
      />
      {result === 'other_provider' && (
        <Problem>
          {t(text.looksOther)}
          <DialogButton onClick={() => onSwitch(draft)}>{t(text.switchOther)}</DialogButton>
        </Problem>
      )}
      {result === 'format' && <Problem>{t(text.format)}</Problem>}
      {result === 'storage' && <Problem>{t('aiChoice.storageFailed')}</Problem>}
      <div className="flex flex-wrap gap-2">
        <DialogButton tone="primary" type="submit" disabled={busy || !draft.trim()}>
          {t('aiChoice.save')}
        </DialogButton>
        {howTo}
        {changing && (
          <DialogButton
            onClick={() => {
              setDraft('');
              setResult(null);
              setChanging(false);
            }}
          >
            {t('common.cancel')}
          </DialogButton>
        )}
      </div>
    </form>
  );
}

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 type-callout text-red">
      {children}
    </div>
  );
}

/** What is worth setting once a key works: translating by itself and, where it costs, where to stop. */
function AfterKey({ limited }: { limited: boolean }) {
  const t = useT();
  const field = useId();
  const autoTranslate = useGriffinTranslationSettings((s) => s.autoTranslate);
  const setAutoTranslate = useGriffinTranslationSettings((s) => s.setAutoTranslate);
  const [limit, setLimit] = useState<number | null>(null);
  const [typed, setTyped] = useState<string | null>(null);

  useEffect(() => {
    if (!limited) return;
    let live = true;
    void desktop?.griffinClaude?.getUsage().then(
      (usage) => live && usage && setLimit(usage.monthlyLimitUsd),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [limited]);

  const keepLimit = async () => {
    const next = Number.parseFloat(typed ?? '');
    setTyped(null);
    if (!Number.isFinite(next) || next < 0 || next === limit) return;
    const usage = await desktop?.griffinClaude?.setMonthlyLimit(next).catch(() => null);
    if (usage) setLimit(usage.monthlyLimitUsd);
  };

  return (
    <>
      <label className="flex cursor-pointer items-center justify-between gap-3 type-body">
        {t('aiLyrics.autoTranslateTitle')}
        <input
          type="checkbox"
          role="switch"
          className={settingsUi.switch}
          checked={autoTranslate}
          onChange={(e) => setAutoTranslate(e.currentTarget.checked)}
        />
      </label>
      {limited && limit !== null && (
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={field} className="type-body">
            {t('aiLyrics.monthlyLimitTitle')}
          </label>
          <input
            id={field}
            type="number"
            min={0}
            step={1}
            className={`${dialogField} !w-24 text-end`}
            value={typed ?? String(limit)}
            onChange={(e) => setTyped(e.currentTarget.value)}
            onBlur={() => void keepLimit()}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        </div>
      )}
    </>
  );
}
