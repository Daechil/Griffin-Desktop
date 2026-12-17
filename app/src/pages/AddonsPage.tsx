import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Dialog, DialogButton, dialogField } from '@/components/Dialog';
import { toast } from '@/state/toast';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { config } from '@/config';
import { useParty } from '@/party/listenTogether';
import {
  addonName,
  addonsEditor,
  checkHealth,
  DEFAULT_LENGTH_SLACK_SEC,
  duplicateOf,
  ensureAddonsLoaded,
  identifyAddon,
  MAX_LENGTH_SLACK_SEC,
  MIN_LENGTH_SLACK_SEC,
  useAddons,
  type AddonConfig,
  type AddonHealth,
} from '@/addons/store';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';
// GRIFFIN: built-in Tidal & Qobuz lossless section + i18n
import { BuiltInLosslessSection } from '@/griffin/lossless/BuiltInLosslessSection';
import { t as i18nT, useT } from '@/i18n';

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

function AddonRow({ source, first, last }: { source: AddonConfig; first: boolean; last: boolean }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  // GRIFFIN: allow editing per-addon custom User-Agent on existing addons
  const [editingUa, setEditingUa] = useState(false);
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
          {/* GRIFFIN: show custom User-Agent badge when configured */}
          {source.userAgent && <span className={`${settingsUi.rowDetail} truncate`}>User-Agent: {source.userAgent}</span>}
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
        {/* GRIFFIN: edit custom User-Agent button */}
        <button className={iconButton} onClick={() => setEditingUa(true)} aria-label={t('settingsAddons.editUaFor', { name: addonName(source) })}>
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
      {editingUa && (
        <EditUserAgentDialog
          source={source}
          onClose={() => setEditingUa(false)}
        />
      )}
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

function AddAddonDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [url, setUrl] = useState('');
  // GRIFFIN: optional per-addon custom User-Agent field
  const [userAgent, setUserAgent] = useState('');
  const add = useMutation({
    mutationFn: async (input: { raw: string; customUserAgent: string }) => {
      const duplicate = duplicateOf(input.raw);
      if (duplicate) throw new Error(t('settingsAddons.duplicateUrl', { name: addonName(duplicate) }));
      return identifyAddon(input.raw, undefined, input.customUserAgent);
    },
    onSuccess: (source) => {
      addonsEditor.add(source);
      toast(t('settingsAddons.addedToast', { name: addonName(source) }));
      onClose();
    },
  });
  const submit = () => {
    if (url.trim() && !add.isPending) add.mutate({ raw: url.trim(), customUserAgent: userAgent });
  };
  return (
    <Dialog
      title={t('settingsAddons.addTitle')}
      description={t('settingsAddons.addDialogDesc')}
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>{t('common.cancel')}</DialogButton>
          <DialogButton tone="primary" type="submit" disabled={!url.trim() || add.isPending}>
            {add.isPending ? t('settingsAccount.checking') : t('settingsAddons.addButton')}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <input
          className={dialogField}
          type="url"
          placeholder="https://addon.example.com"
          value={url}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(e) => {
            setUrl(e.currentTarget.value);
            add.reset();
          }}
          aria-label={t('settingsAddons.addonUrlAria')}
          aria-invalid={!!add.error}
        />
        {/* GRIFFIN: optional custom User-Agent input */}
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
        {add.error && <span className="type-callout text-red">{add.error.message}</span>}
      </div>
    </Dialog>
  );
}
