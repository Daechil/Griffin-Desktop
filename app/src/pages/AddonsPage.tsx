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
// GRIFFIN: built-in Tidal & Qobuz lossless section
import { BuiltInLosslessSection } from '@/griffin/lossless/BuiltInLosslessSection';

/** The phone's "Track length tolerance" slider, as a menu: 0 to 10 seconds. */
const SLACK_CHOICES = Array.from({ length: MAX_LENGTH_SLACK_SEC - MIN_LENGTH_SLACK_SEC + 1 }, (_, i) => {
  const sec = MIN_LENGTH_SLACK_SEC + i;
  return { value: sec, label: `${sec} s${sec === DEFAULT_LENGTH_SLACK_SEC ? ' (default)' : ''}` };
});

/** Addons (the phone's Sources screen, for addons): add, test, order, switch off, pick a quality. */
export default function AddonsPage() {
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

  if (!config.desktop) {
    return (
      <div className={settingsUi.centered}>
        <PageHeader title="Addons" back fallback="/settings" />
        <p className={`${settingsUi.footer} mt-5`}>Addons are available in the BitChord desktop app and the Android app.</p>
      </div>
    );
  }

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Addons" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <Toggle
            label="Play From Addons"
            detail="When an addon has a song, play it from there, in the best quality it offers. YouTube Music plays the rest."
            checked={playFromAddons}
            onChange={setPlayFromAddons}
          />
          {/* Off for the length of a party, as on the phone: a sync must never wait on an addon. */}
          <Toggle
            label="Direct Source Stream"
            detail={
              inParty
                ? 'Off while you’re in a Listen Together party.'
                : 'Wait for your addons before a song starts, so it plays from one from the first note. Off, a song starts on whichever answers first, and a better copy takes over mid-song.'
            }
            checked={directSourceStream && !inParty}
            onChange={setDirectSourceStream}
            disabled={inParty}
          />
          <div className={settingsUi.integrationPlain}>
            <span className={settingsUi.integrationName}>Track Length Tolerance</span>
            <Select<number>
              value={lengthSlackSec}
              options={SLACK_CHOICES}
              onChange={setLengthSlackSec}
              label="Track length tolerance"
            />
          </div>
        </section>
        <p className={settingsUi.footer}>
          How far an addon’s copy may run from the song’s length and still count as the same recording. Larger accepts more
          matches; smaller is stricter. The default is {DEFAULT_LENGTH_SLACK_SEC} seconds. When a song plays from YouTube, the
          addons keep looking, and a lossless copy, or one clearly better than YouTube’s, takes over. Upgrade Quality and Revert to
          Original in the song’s menu do it by hand.
        </p>

        {/* GRIFFIN: built-in Tidal & Qobuz lossless sources */}
        <BuiltInLosslessSection />

        <h2 className={settingsUi.sectionHeader}>Your Addons</h2>
        <section className={settingsUi.group}>
          {loaded && sources.map((source, i) => <AddonRow key={source.id} source={source} first={i === 0} last={i === sources.length - 1} />)}
          <AddAddon />
        </section>
        <p className={settingsUi.footer}>
          An addon is a server you host or were given a link to. BitChord asks it for songs over plain HTTP; no code is downloaded or run.
          Addons are asked in this order, before YouTube Music.
        </p>
      </div>
    </div>
  );
}

function healthLine(health: AddonHealth | undefined, pending: boolean): { text: string; tone: string } {
  if (pending || !health) return { text: 'Checking…', tone: 'text-secondary' };
  if (health.kind === 'ok') return { text: health.detail ? `Working · ${health.detail}` : 'Working', tone: 'text-secondary' };
  if (health.kind === 'rejected') return { text: health.reason, tone: 'text-red' };
  return { text: `Not answering: ${health.reason}`, tone: 'text-secondary' };
}

function AddonRow({ source, first, last }: { source: AddonConfig; first: boolean; last: boolean }) {
  const [confirming, setConfirming] = useState(false);
  // GRIFFIN: allow editing per-addon custom User-Agent on existing addons
  const [editingUa, setEditingUa] = useState(false);
  const health = useQuery({
    queryKey: ['addons', 'health', source.id, source.baseUrl, source.pickedQuality, source.userAgent ?? ''],
    queryFn: () => checkHealth(source),
    staleTime: 60_000,
    enabled: source.enabled,
  });
  const line = source.enabled ? healthLine(health.data, health.isFetching) : { text: 'Off', tone: 'text-secondary' };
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
          {source.bitchordAuth === true && <span className={settingsUi.rowDetail}>Asks for BitChord verification</span>}
          {/* GRIFFIN: show custom User-Agent badge when configured */}
          {source.userAgent && <span className={`${settingsUi.rowDetail} truncate`}>User-Agent: {source.userAgent}</span>}
        </div>
      </div>
      <div className="flex flex-none items-center gap-1.5">
        {source.qualityOptions.length > 1 && (
          <Select<string>
            label={`Quality for ${addonName(source)}`}
            value={source.pickedQuality ?? source.qualityOptions[0]!.value}
            options={source.qualityOptions.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(value) => addonsEditor.setPickedQuality(source.id, value === source.qualityOptions[0]!.value ? null : value)}
          />
        )}
        {/* GRIFFIN: edit custom User-Agent button */}
        <button className={iconButton} onClick={() => setEditingUa(true)} aria-label={`Edit User-Agent for ${addonName(source)}`}>
          <Pencil size={14} />
        </button>
        <button className={iconButton} disabled={first} onClick={() => addonsEditor.move(source.id, -1)} aria-label="Ask it earlier">
          <ChevronUp size={16} />
        </button>
        <button className={iconButton} disabled={last} onClick={() => addonsEditor.move(source.id, 1)} aria-label="Ask it later">
          <ChevronDown size={16} />
        </button>
        <button className={iconButton} onClick={() => setConfirming(true)} aria-label={`Remove ${addonName(source)}`}>
          <Trash2 size={15} />
        </button>
        <input
          type="checkbox"
          className={settingsUi.switch}
          checked={source.enabled}
          onChange={(e) => addonsEditor.setEnabled(source.id, e.currentTarget.checked)}
          aria-label={`Use ${addonName(source)}`}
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
          title={`Remove ${addonName(source)}?`}
          confirmLabel="Remove"
          onConfirm={() => {
            setConfirming(false);
            addonsEditor.remove(source.id);
          }}
          onCancel={() => setConfirming(false)}
        >
          BitChord stops asking it for songs. You can add it again with its URL.
        </ConfirmDialog>
      )}
    </div>
  );
}

const iconButton = 'grid size-7 place-items-center rounded-full text-secondary hover:bg-quaternary disabled:opacity-30 disabled:hover:bg-transparent';

/** The phone's "Add an addon" row: a popup asks for the URL and identifies the addon before saving it. */
function AddAddon() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={`${settingsUi.row} w-full cursor-pointer gap-3 text-start`} onClick={() => setOpen(true)}>
        <span className="grid size-7 flex-none place-items-center rounded-full bg-key-bg text-white" aria-hidden="true">
          <Plus size={16} strokeWidth={2.4} />
        </span>
        <span className={settingsUi.rowText}>
          <span className="text-key">Add an Addon</span>
          <span className={settingsUi.rowDetail}>Point BitChord at an addon server you host or were given a link to</span>
        </span>
      </button>
      {open && <AddAddonDialog onClose={() => setOpen(false)} />}
    </>
  );
}

// GRIFFIN: dialog for editing an existing addon's optional custom User-Agent
function EditUserAgentDialog({ source, onClose }: { source: AddonConfig; onClose: () => void }) {
  const [userAgent, setUserAgent] = useState(source.userAgent ?? '');
  const submit = () => {
    addonsEditor.setUserAgent(source.id, userAgent);
    toast(userAgent.trim() ? `Updated User-Agent for ${addonName(source)}` : `Reset User-Agent for ${addonName(source)}`);
    onClose();
  };
  return (
    <Dialog
      title={`User-Agent for ${addonName(source)}`}
      description="Optional custom User-Agent header for this addon's requests. Leave blank to use the default Griffin User-Agent."
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>Cancel</DialogButton>
          <DialogButton tone="primary" type="submit">
            Save
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <input
          className={dialogField}
          type="text"
          placeholder="Default Griffin User-Agent"
          value={userAgent}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(e) => setUserAgent(e.currentTarget.value)}
          aria-label="Custom User-Agent (optional)"
        />
      </div>
    </Dialog>
  );
}

function AddAddonDialog({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState('');
  // GRIFFIN: optional per-addon custom User-Agent field
  const [userAgent, setUserAgent] = useState('');
  const add = useMutation({
    mutationFn: async (input: { raw: string; customUserAgent: string }) => {
      const duplicate = duplicateOf(input.raw);
      if (duplicate) throw new Error(`${addonName(duplicate)} already uses this address`);
      return identifyAddon(input.raw, undefined, input.customUserAgent);
    },
    onSuccess: (source) => {
      addonsEditor.add(source);
      toast(`Added ${addonName(source)}`);
      onClose();
    },
  });
  const submit = () => {
    if (url.trim() && !add.isPending) add.mutate({ raw: url.trim(), customUserAgent: userAgent });
  };
  return (
    <Dialog
      title="Add an Addon"
      description="Paste the addon’s URL, either its root or its manifest.json. BitChord reads what it can search and stream, then asks it for tracks over plain HTTP."
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>Cancel</DialogButton>
          <DialogButton tone="primary" type="submit" disabled={!url.trim() || add.isPending}>
            {add.isPending ? 'Checking…' : 'Add'}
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
          aria-label="Addon URL"
          aria-invalid={!!add.error}
        />
        {/* GRIFFIN: optional custom User-Agent input */}
        <input
          className={dialogField}
          type="text"
          placeholder="Custom User-Agent (optional)"
          value={userAgent}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setUserAgent(e.currentTarget.value);
            add.reset();
          }}
          aria-label="Custom User-Agent (optional)"
        />
        {add.error && <span className="type-callout text-red">{add.error.message}</span>}
      </div>
    </Dialog>
  );
}
