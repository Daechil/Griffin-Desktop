import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Dialog, DialogButton, dialogField } from '@/components/Dialog';
import { toast } from '@/state/toast';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { config } from '@/config';
import { desktop } from '@/desktop';
import { useParty } from '@/party/listenTogether';
import {
  addonName,
  addonsEditor,
  checkHealth,
  DEFAULT_LENGTH_SLACK_SEC,
  duplicateOf,
  ensureAddonsLoaded,
  identifyAddon,
  isMuzoAddon,
  MAX_LENGTH_SLACK_SEC,
  MIN_LENGTH_SLACK_SEC,
  useAddons,
  type AddonConfig,
  type AddonHealth,
} from '@/addons/store';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';
// GRIFFIN: built-in Tidal & Qobuz lossless section, Muzo helpers, session failure clear, + i18n
import { BuiltInLosslessSection } from '@/griffin/lossless/BuiltInLosslessSection';
import { clearSessionFailuresForSource } from '@/griffin/lossless/losslessResolve';
import type { MuzoKeySaveError, MuzoTestResult } from '@/griffin/lossless/types';
import { t as i18nT, useT } from '@/i18n';
import { useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { Tip } from '@/griffin/guide/tips';
import { isMuzoUrl, MUZO_ENDPOINT, MUZO_LABEL, validateMuzoApiKey } from '@bitchord/shared/griffin/muzo';

/** Addons (the phone's Sources screen, for addons): add, test, order, switch off, pick a quality. */
export default function AddonsPage() {
  const t = useT();
  const loaded = useAddons((s) => s.loaded);
  const sources = useAddons((s) => s.sources);
  const playFromAddons = useAddons((s) => s.playFromAddons);
  const setPlayFromAddons = useAddons((s) => s.setPlayFromAddons);
  const directSourceStream = useAddons((s) => s.directSourceStream);
  const setDirectSourceStream = useAddons((s) => s.setDirectSourceStream);
  const lengthSlackSec = useAddons((s) => s.lengthSlackSec);
  const setLengthSlackSec = useAddons((s) => s.setLengthSlackSec);
  const inParty = useParty((s) => !!s.code);
  // GRIFFIN: known once Tidal and Qobuz's state is in
  const noLossless = useGriffinLossless((s) => !!s.snapshot && Object.values(s.snapshot.providers).every((p) => !p.enabled));
  useEffect(() => void ensureAddonsLoaded(), []);

  const slackChoices = Array.from({ length: MAX_LENGTH_SLACK_SEC - MIN_LENGTH_SLACK_SEC + 1 }, (_, i) => {
    const sec = MIN_LENGTH_SLACK_SEC + i;
    return {
      value: sec,
      label: sec === DEFAULT_LENGTH_SLACK_SEC ? t('settingsAddons.secOptionDefault', { sec }) : t('settingsAddons.secOption', { sec }),
    };
  });

  if (!config.desktop) {
    return (
      <div className={settingsUi.centered}>
        <PageHeader title={t('settings.addonsTitle')} back fallback="/settings" />
        <p className={`${settingsUi.footer} mt-5`}>{t('settingsAddons.desktopOnly')}</p>
      </div>
    );
  }

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.addonsTitle')} back fallback="/settings" />
      <div className={settingsUi.body}>
        {/* GRIFFIN: one-time tip */}
        <Tip id="sources" when={noLossless} title={t('tip.sources.title')} text={t('tip.sources.text')} />
        <section className={settingsUi.group}>
          <Toggle
            label={t('settingsAddons.playFromAddonsLabel')}
            detail={t('settingsAddons.playFromAddonsDetail')}
            checked={playFromAddons}
            onChange={setPlayFromAddons}
          />
          {/* Off for the length of a party, as on the phone: a sync must never wait on an addon. */}
          <Toggle
            label={t('settingsAddons.directStreamLabel')}
            detail={inParty ? t('settingsAddons.directStreamParty') : t('settingsAddons.directStreamDetail')}
            checked={directSourceStream && !inParty}
            onChange={setDirectSourceStream}
            disabled={inParty}
          />
          <div className={settingsUi.integrationPlain}>
            <span className={settingsUi.integrationName}>{t('settingsAddons.lengthToleranceLabel')}</span>
            <Select<number>
              value={lengthSlackSec}
              options={slackChoices}
              onChange={setLengthSlackSec}
              label={t('settingsAddons.lengthToleranceAria')}
            />
          </div>
        </section>
        <p className={settingsUi.footer}>{t('settingsAddons.toleranceFooter', { sec: DEFAULT_LENGTH_SLACK_SEC })}</p>

        {/* GRIFFIN: built-in Tidal & Qobuz lossless sources */}
        <BuiltInLosslessSection />

        <h2 className={settingsUi.sectionHeader}>{t('settingsAddons.yourAddons')}</h2>
        <section className={settingsUi.group}>
          {loaded && sources.map((source, i) => <AddonRow key={source.id} source={source} first={i === 0} last={i === sources.length - 1} />)}
          <AddAddon />
        </section>
        <p className={settingsUi.footer}>{t('settingsAddons.yourAddonsFooter')}</p>
      </div>
    </div>
  );
}

function healthLine(health: AddonHealth | undefined, pending: boolean): { text: string; tone: string } {
  if (pending || !health) return { text: i18nT('settingsAccount.checking'), tone: 'text-secondary' };
  if (health.kind === 'ok') {
    return {
      text: health.detail ? i18nT('settingsAddons.workingDetail', { detail: health.detail }) : i18nT('settingsAddons.working'),
      tone: 'text-secondary',
    };
  }
  if (health.kind === 'rejected') return { text: health.reason, tone: 'text-red' };
  return { text: i18nT('settingsAddons.notAnswering', { reason: health.reason }), tone: 'text-secondary' };
}

function muzoSaveErrorMessage(error: MuzoKeySaveError | undefined): string {
  switch (error) {
    case 'too_long':
      return i18nT('settingsAddons.muzoKeyTooLong');
    case 'storage_unavailable':
      return i18nT('settingsAddons.muzoStorageUnavailable');
    case 'encrypt_failed':
      return i18nT('settingsAddons.muzoEncryptFailed');
    case 'write_failed':
      return i18nT('settingsAddons.muzoWriteFailed');
    case 'empty_or_invalid':
    default:
      return i18nT('settingsAddons.muzoKeyInvalid');
  }
}

function muzoTestResultMessage(result: MuzoTestResult | null | undefined): { ok: boolean; text: string } {
  if (!result) return { ok: false, text: i18nT('settingsAddons.muzoNetworkError') };
  if (result.ok) return { ok: true, text: i18nT('settingsAddons.muzoTestOk') };
  if (result.kind === 'rate_limited') return { ok: false, text: i18nT('settingsAddons.muzoRateLimited') };
  if (result.errorCode === 'key_required') return { ok: false, text: i18nT('settingsAddons.muzoKeyRequired') };
  if (result.errorCode === 'invalid_key') return { ok: false, text: i18nT('settingsAddons.muzoKeyInvalid') };
  if (result.errorCode === 'redirect_blocked') return { ok: false, text: i18nT('settingsAddons.muzoRedirectBlocked') };
  if (result.kind === 'rejected') {
    return {
      ok: false,
      text: result.reason
        ? i18nT('settingsAddons.muzoKeyRefusedDetail', { detail: result.reason })
        : i18nT('settingsAddons.muzoKeyRefused'),
    };
  }
  return { ok: false, text: result.reason ?? i18nT('settingsAddons.muzoNetworkError') };
}

function AddonRow({ source, first, last }: { source: AddonConfig; first: boolean; last: boolean }) {
  const t = useT();
  const muzo = isMuzoAddon(source);
  const [confirming, setConfirming] = useState(false);
  // GRIFFIN: allow editing per-addon custom User-Agent (or Muzo API key for Muzo addons)
  const [editing, setEditing] = useState(false);
  const muzoStatus = useQuery({
    queryKey: ['addons', 'muzo-status', source.id],
    queryFn: async () => (await desktop?.griffinLossless?.muzoKeyStatus?.(source.id)) ?? null,
    staleTime: 30_000,
    enabled: muzo,
  });
  const health = useQuery({
    queryKey: ['addons', 'health', source.id, source.baseUrl, source.pickedQuality, source.userAgent ?? ''],
    queryFn: () => checkHealth(source),
    staleTime: 60_000,
    enabled: source.enabled,
  });
  const line = source.enabled ? healthLine(health.data, health.isFetching) : { text: t('common.off'), tone: 'text-secondary' };
  const dot = !source.enabled ? 'bg-tertiary' : health.data?.kind === 'ok' ? 'bg-green' : health.data?.kind === 'rejected' ? 'bg-red' : 'bg-tertiary';
  let host = '';
  try {
    host = new URL(source.baseUrl).host;
  } catch {
    host = source.baseUrl;
  }

  return (
    <div className={`${settingsUi.row} flex-wrap gap-y-2`}>
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className={`mt-[7px] size-2 flex-none rounded-full ${dot}`} aria-hidden />
        <div className={`${settingsUi.rowText} min-w-0`}>
          <span className="truncate">{addonName(source)}</span>
          <span className={`${settingsUi.rowDetail} truncate`}>{host}</span>
          <span className={`${settingsUi.rowDetail} ${line.tone}`}>{line.text}</span>
          {source.bitchordAuth === true && <span className={settingsUi.rowDetail}>{t('settingsAddons.asksAuth')}</span>}
          {/* GRIFFIN: show renderer-safe Muzo key status (never raw key) or custom User-Agent badge */}
          {muzo ? (
            <span className={`${settingsUi.rowDetail} ${muzoStatus.data?.hasKey ? 'text-secondary' : 'text-red'}`}>
              {muzoStatus.data?.hasKey
                ? muzoStatus.data.maskedHint
                  ? t('settingsAddons.muzoKeySavedHint', { hint: muzoStatus.data.maskedHint })
                  : t('settingsAddons.muzoKeySaved')
                : t('settingsAddons.muzoKeyNotSet')}
            </span>
          ) : (
            source.userAgent && <span className={`${settingsUi.rowDetail} truncate`}>User-Agent: {source.userAgent}</span>
          )}
        </div>
      </div>
      <div className="flex flex-none items-center gap-1.5">
        {source.qualityOptions.length > 1 && (
          <Select<string>
            label={t('settingsAddons.qualityFor', { name: addonName(source) })}
            value={source.pickedQuality ?? source.qualityOptions[0]!.value}
            options={source.qualityOptions.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(value) => addonsEditor.setPickedQuality(source.id, value === source.qualityOptions[0]!.value ? null : value)}
          />
        )}
        {/* GRIFFIN: edit Muzo API key or custom User-Agent button */}
        <button
          className={iconButton}
          onClick={() => setEditing(true)}
          aria-label={muzo ? t('settingsAddons.muzoEditKeyFor', { name: addonName(source) }) : t('settingsAddons.editUaFor', { name: addonName(source) })}
        >
          <Pencil size={14} />
        </button>
        <button className={iconButton} disabled={first} onClick={() => addonsEditor.move(source.id, -1)} aria-label={t('settingsAddons.moveEarlier')}>
          <ChevronUp size={16} />
        </button>
        <button className={iconButton} disabled={last} onClick={() => addonsEditor.move(source.id, 1)} aria-label={t('settingsAddons.moveLater')}>
          <ChevronDown size={16} />
        </button>
        <button className={iconButton} onClick={() => setConfirming(true)} aria-label={t('upNext.removeTrack', { title: addonName(source) })}>
          <Trash2 size={15} />
        </button>
        <input
          type="checkbox"
          className={settingsUi.switch}
          checked={source.enabled}
          onChange={(e) => addonsEditor.setEnabled(source.id, e.currentTarget.checked)}
          aria-label={t('lossless.useProvider', { label: addonName(source) })}
        />
      </div>
      {editing &&
        (muzo ? (
          <EditMuzoKeyDialog source={source} onClose={() => setEditing(false)} />
        ) : (
          <EditUserAgentDialog source={source} onClose={() => setEditing(false)} />
        ))}
      {confirming && (
        <ConfirmDialog
          title={t('settingsAddons.removeTitle', { name: addonName(source) })}
          confirmLabel={t('common.remove')}
          onConfirm={() => {
            setConfirming(false);
            addonsEditor.remove(source.id);
          }}
          onCancel={() => setConfirming(false)}
        >
          {t('settingsAddons.removeBody')}
        </ConfirmDialog>
      )}
    </div>
  );
}

const iconButton = 'grid size-7 place-items-center rounded-full text-secondary hover:bg-quaternary disabled:opacity-30 disabled:hover:bg-transparent';

/** The phone's "Add an addon" row: a popup asks for the URL and identifies the addon before saving it. */
function AddAddon() {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={`${settingsUi.row} w-full cursor-pointer gap-3 text-start`} onClick={() => setOpen(true)}>
        <span className="grid size-7 flex-none place-items-center rounded-full bg-key-bg text-white" aria-hidden="true">
          <Plus size={16} strokeWidth={2.4} />
        </span>
        <span className={settingsUi.rowText}>
          <span className="text-key">{t('settingsAddons.addTitle')}</span>
          <span className={settingsUi.rowDetail}>{t('settingsAddons.addSub')}</span>
        </span>
      </button>
      {open && <AddAddonDialog onClose={() => setOpen(false)} />}
    </>
  );
}

// GRIFFIN: dialog for editing an existing addon's optional custom User-Agent
function EditUserAgentDialog({ source, onClose }: { source: AddonConfig; onClose: () => void }) {
  const t = useT();
  const [userAgent, setUserAgent] = useState(source.userAgent ?? '');
  const submit = () => {
    addonsEditor.setUserAgent(source.id, userAgent);
    toast(
      userAgent.trim()
        ? t('settingsAddons.uaUpdatedToast', { name: addonName(source) })
        : t('settingsAddons.uaResetToast', { name: addonName(source) }),
    );
    onClose();
  };
  return (
    <Dialog
      title={t('settingsAddons.uaDialogTitle', { name: addonName(source) })}
      description={t('settingsAddons.uaDialogDesc')}
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>{t('common.cancel')}</DialogButton>
          <DialogButton tone="primary" type="submit">
            {t('common.save')}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <input
          className={dialogField}
          type="text"
          placeholder={t('settingsAddons.uaPlaceholder')}
          value={userAgent}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(e) => setUserAgent(e.currentTarget.value)}
          aria-label={t('settingsAddons.uaAria')}
        />
      </div>
    </Dialog>
  );
}

// GRIFFIN: dialog for testing & replacing an existing Muzo addon's personal API key (never reads raw key into DOM)
function EditMuzoKeyDialog({ source, onClose }: { source: AddonConfig; onClose: () => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [apiKey, setApiKey] = useState('');
  const [statusNotice, setStatusNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const keyStatus = useQuery({
    queryKey: ['addons', 'muzo-status', source.id],
    queryFn: async () => (await desktop?.griffinLossless?.muzoKeyStatus?.(source.id)) ?? null,
    staleTime: 10_000,
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      const candidate = apiKey.trim();
      if (candidate) {
        const validation = validateMuzoApiKey(candidate);
        if (!validation.ok) {
          return { ok: false, text: muzoSaveErrorMessage(validation.error) };
        }
        const res = await desktop?.griffinLossless?.muzoTestKey?.(source.id, { apiKey: candidate });
        return muzoTestResultMessage(res);
      }
      const res = await desktop?.griffinLossless?.muzoTestKey?.(source.id);
      return muzoTestResultMessage(res);
    },
    onSuccess: (notice) => setStatusNotice(notice),
    onError: () => setStatusNotice({ ok: false, text: t('settingsAddons.muzoNetworkError') }),
  });

  const saveMutation = useMutation({
    mutationFn: async (rawKey: string) => {
      const validation = validateMuzoApiKey(rawKey);
      if (!validation.ok) {
        throw new Error(muzoSaveErrorMessage(validation.error));
      }
      const res = await desktop?.griffinLossless?.muzoSetKey?.(source.id, validation.key);
      if (!res?.ok) {
        throw new Error(muzoSaveErrorMessage(res?.error));
      }
      return res;
    },
    onSuccess: () => {
      setApiKey('');
      clearSessionFailuresForSource(source.id);
      void queryClient.invalidateQueries({ queryKey: ['addons', 'muzo-status', source.id] });
      void queryClient.invalidateQueries({ queryKey: ['addons', 'health', source.id] });
      toast(t('settingsAddons.muzoKeyUpdatedToast', { name: addonName(source) }));
      onClose();
    },
    onError: (err: Error) => {
      setApiKey('');
      setStatusNotice({ ok: false, text: err.message });
    },
  });

  const submit = () => {
    if (!apiKey.trim() || saveMutation.isPending) return;
    setStatusNotice(null);
    saveMutation.mutate(apiKey);
  };

  return (
    <Dialog
      title={t('settingsAddons.muzoKeyDialogTitle', { name: addonName(source) })}
      description={t('settingsAddons.muzoKeyDialogDesc')}
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>{t('common.cancel')}</DialogButton>
          <DialogButton
            onClick={() => {
              setStatusNotice(null);
              testMutation.mutate();
            }}
            disabled={testMutation.isPending || saveMutation.isPending || (!apiKey.trim() && !keyStatus.data?.hasKey)}
          >
            {testMutation.isPending ? t('settingsAddons.muzoTesting') : t('settingsAddons.muzoTestButton')}
          </DialogButton>
          <DialogButton tone="primary" type="submit" disabled={!apiKey.trim() || saveMutation.isPending}>
            {t('common.save')}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <span className={`type-callout ${keyStatus.data?.hasKey ? 'text-secondary' : 'text-red'}`}>
          {keyStatus.data?.hasKey
            ? keyStatus.data.maskedHint
              ? t('settingsAddons.muzoKeySavedHint', { hint: keyStatus.data.maskedHint })
              : t('settingsAddons.muzoKeySaved')
            : t('settingsAddons.muzoKeyNotSet')}
        </span>
        <input
          className={dialogField}
          type="password"
          placeholder={t('settingsAddons.muzoNewKeyPlaceholder')}
          value={apiKey}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(e) => {
            setApiKey(e.currentTarget.value);
            setStatusNotice(null);
          }}
          aria-label={t('settingsAddons.muzoApiKeyLabel')}
        />
        {statusNotice && (
          <span className={`type-callout ${statusNotice.ok ? 'text-green' : 'text-red'}`}>{statusNotice.text}</span>
        )}
      </div>
    </Dialog>
  );
}

function AddAddonDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [url, setUrl] = useState('');
  // GRIFFIN: optional per-addon custom User-Agent field (hidden when Muzo URL is detected)
  const [userAgent, setUserAgent] = useState('');
  // GRIFFIN: masked personal API key field shown only when Muzo (`data.kouzu.in`) URL is detected
  const [apiKey, setApiKey] = useState('');
  const [testNotice, setTestNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const muzo = isMuzoUrl(url);

  const testMuzo = useMutation({
    mutationFn: async (rawKey: string) => {
      if (!rawKey.trim()) {
        return { ok: false, text: t('settingsAddons.muzoKeyRequired') };
      }
      const validation = validateMuzoApiKey(rawKey);
      if (!validation.ok) {
        return { ok: false, text: muzoSaveErrorMessage(validation.error) };
      }
      const res = await desktop?.griffinLossless?.muzoTestKey?.('', { apiKey: validation.key });
      return muzoTestResultMessage(res);
    },
    onSuccess: (notice) => setTestNotice(notice),
    onError: () => setTestNotice({ ok: false, text: t('settingsAddons.muzoNetworkError') }),
  });

  const add = useMutation({
    mutationFn: async (input: { raw: string; customUserAgent: string; muzoApiKey: string }) => {
      const duplicate = duplicateOf(input.raw);
      if (duplicate) throw new Error(t('settingsAddons.duplicateUrl', { name: addonName(duplicate) }));
      if (isMuzoUrl(input.raw)) {
        if (!input.muzoApiKey.trim()) {
          throw new Error(t('settingsAddons.muzoKeyRequired'));
        }
        const validation = validateMuzoApiKey(input.muzoApiKey);
        if (!validation.ok) {
          throw new Error(muzoSaveErrorMessage(validation.error));
        }
        const configId = crypto.randomUUID();
        const saved = await desktop?.griffinLossless?.muzoSetKey?.(configId, validation.key);
        if (!saved?.ok) {
          throw new Error(muzoSaveErrorMessage(saved?.error));
        }
        const muzoConfig: AddonConfig = {
          id: configId,
          label: MUZO_LABEL,
          baseUrl: MUZO_ENDPOINT,
          enabled: true,
          qualityOptions: [],
          pickedQuality: null,
          bitchordAuth: false,
          downloadsAllowed: true,
        };
        return muzoConfig;
      }
      return identifyAddon(input.raw, undefined, input.customUserAgent);
    },
    onSuccess: (source) => {
      setApiKey('');
      addonsEditor.add(source);
      toast(t('settingsAddons.addedToast', { name: addonName(source) }));
      onClose();
    },
  });

  const canSubmit = Boolean(url.trim()) && (!muzo || Boolean(apiKey.trim())) && !add.isPending;

  const submit = () => {
    if (!url.trim() || add.isPending) return;
    if (muzo && !apiKey.trim()) {
      setTestNotice({ ok: false, text: t('settingsAddons.muzoKeyRequired') });
      return;
    }
    add.mutate({ raw: url.trim(), customUserAgent: userAgent, muzoApiKey: apiKey });
  };

  return (
    <Dialog
      title={t('settingsAddons.addTitle')}
      description={muzo ? t('settingsAddons.muzoApiKeyDesc') : t('settingsAddons.addDialogDesc')}
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>{t('common.cancel')}</DialogButton>
          {muzo && (
            <DialogButton
              onClick={() => {
                setTestNotice(null);
                testMuzo.mutate(apiKey);
              }}
              disabled={!apiKey.trim() || testMuzo.isPending || add.isPending}
            >
              {testMuzo.isPending ? t('settingsAddons.muzoTesting') : t('settingsAddons.muzoTestButton')}
            </DialogButton>
          )}
          <DialogButton tone="primary" type="submit" disabled={!canSubmit}>
            {add.isPending ? t('settingsAccount.checking') : t('settingsAddons.addButton')}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <input
          className={dialogField}
          type="text"
          placeholder="https://addon.example.com"
          value={url}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(e) => {
            setUrl(e.currentTarget.value);
            setTestNotice(null);
            add.reset();
          }}
          aria-label={t('settingsAddons.addonUrlAria')}
          aria-invalid={!!add.error}
        />
        {muzo ? (
          /* GRIFFIN: masked personal Muzo API key input (replaces User-Agent when data.kouzu.in is detected) */
          <input
            className={dialogField}
            type="password"
            placeholder={t('settingsAddons.muzoApiKeyPlaceholder')}
            value={apiKey}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setApiKey(e.currentTarget.value);
              setTestNotice(null);
              add.reset();
            }}
            aria-label={t('settingsAddons.muzoApiKeyLabel')}
            aria-invalid={!!add.error}
          />
        ) : (
          /* GRIFFIN: optional custom User-Agent input */
          <input
            className={dialogField}
            type="text"
            placeholder={t('settingsAddons.uaAria')}
            value={userAgent}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setUserAgent(e.currentTarget.value);
              add.reset();
            }}
            aria-label={t('settingsAddons.uaAria')}
          />
        )}
        {testNotice && (
          <span className={`type-callout ${testNotice.ok ? 'text-green' : 'text-red'}`}>{testNotice.text}</span>
        )}
        {add.error && <span className="type-callout text-red">{add.error.message}</span>}
      </div>
    </Dialog>
  );
}
