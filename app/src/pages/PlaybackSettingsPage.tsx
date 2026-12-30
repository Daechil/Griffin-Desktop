import { AudioLines, AudioWaveform, Captions, Gauge, ListMusic, MonitorSmartphone, RefreshCw, Speaker } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { config } from '@/config';
import {
  BIT_PERFECT_HIDDEN,
  isBitPerfectBypassActive,
  isBitPerfectEligibleDevice,
  isBluetoothOutputDevice,
  useDesktopSettings,
  useExclusiveCapabilities,
  useExclusiveDevices,
  useExclusiveSupported,
  useSetDesktopSettings,
} from '@/desktop';
import { useParty } from '@/party/listenTogether';
import { AUTOMIX_BARS } from '@/playback/automix/choices';
import { useTurnOnAutomix } from '@/shell/AutomixWarning';
import { BitPerfectMark } from '@/shell/QualityBadge';
import { CROSSFADE_CHOICES, usePlayer } from '@/state/player';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

const AUTO_EXTERNAL_VALUE = '__auto__';

function formatRateKhz(hz: number): string {
  if (!hz) return '';
  const khz = hz / 1000;
  return Number.isInteger(khz) ? `${khz} kHz` : `${khz.toFixed(1)} kHz`;
}

/** Playback settings: autoplay, crossfade, automix, nerd stats, and experimental direct DAC output. */
export default function PlaybackSettingsPage() {
  const t = useT();
  const autoplay = usePlayer((s) => s.autoplay);
  const crossfadeSec = usePlayer((s) => s.crossfadeSec);
  const automix = usePlayer((s) => s.automix);
  const automixBars = usePlayer((s) => s.automixBars);
  const showNerdStats = usePlayer((s) => s.showNerdStats);
  const showLyricsSyncStats = usePlayer((s) => s.showLyricsSyncStats); // GRIFFIN
  const syncSong = usePlayer((s) => s.syncSong);
  const { setAutoplay, setCrossfade, setAutomix, setAutomixBars, setShowNerdStats, setShowLyricsSyncStats, setSyncSong } = usePlayer.getState();
  const automixWarning = useTurnOnAutomix();

  const settings = useDesktopSettings();
  const set = useSetDesktopSettings();
  const capabilities = useExclusiveCapabilities();
  const caps = capabilities.data;
  const exclusiveSupported = useExclusiveSupported();
  const exclusiveOn = settings.data?.bitPerfectAudio ?? false;
  const deviceId = settings.data?.bitPerfectDeviceId ?? null;
  const exclusiveState = usePlayer((s) => s.exclusiveState);
  // Windows-only (WASAPI Exclusive): macOS and Linux never see this section.
  // Hidden for now (BIT_PERFECT_HIDDEN in desktop.ts).
  const supportsPlatformAudio = !BIT_PERFECT_HIDDEN && config.desktop && caps?.backend === 'wasapi';

  const devices = useExclusiveDevices(Boolean(supportsPlatformAudio && exclusiveSupported.data));

  useEffect(() => {
    if (!supportsPlatformAudio || !exclusiveSupported.data || typeof navigator === 'undefined' || !navigator.mediaDevices) return;
    const onChange = () => void devices.refetch();
    navigator.mediaDevices.addEventListener?.('devicechange', onChange);
    return () => navigator.mediaDevices.removeEventListener?.('devicechange', onChange);
  }, [devices, exclusiveSupported.data, supportsPlatformAudio]);

  const deviceOptions = useMemo(() => {
    const list = devices.data ?? [];
    const options: { value: string; label: string }[] = [
      { value: AUTO_EXTERNAL_VALUE, label: t('settingsPlayback.autoExternal') },
    ];
    const selectable = list.filter(isBitPerfectEligibleDevice);
    for (const d of selectable) {
      const tags: string[] = [];
      if (d.isExternal) tags.push(/usb/i.test(d.enumerator) ? 'USB' : t('settingsPlayback.tagExternal'));
      if (d.isDefault) tags.push(t('settingsPlayback.tagDefault'));
      const suffix = tags.length ? ` · ${tags.join(', ')}` : '';
      options.push({ value: d.id, label: `${d.name}${suffix}` });
    }
    if (deviceId && !selectable.some((d) => d.id === deviceId)) {
      options.push({ value: deviceId, label: t('settingsPlayback.disconnectedDevice') });
    }
    return options;
  }, [deviceId, devices.data, t]);

  const activeSummary = useMemo(() => {
    if (caps && !caps.supported) {
      return caps.reason ?? t('settingsPlayback.unavailableOnOs', { backend: caps.backendLabel, os: caps.osName });
    }
    if (!exclusiveOn) return t('settingsPlayback.exclusiveOff');
    if (exclusiveState?.active) {
      return t('settingsPlayback.exclusiveActive', {
        backend: caps?.backendLabel ?? t('settingsPlayback.direct'),
        device: exclusiveState.deviceName,
        bits: exclusiveState.outputBitDepth,
        rate: formatRateKhz(exclusiveState.outputSampleRateHz),
      });
    }
    const list = devices.data ?? [];
    const extCount = list.filter(isBitPerfectEligibleDevice).length;
    if (!deviceId && list.some((d) => d.isDefault && isBluetoothOutputDevice(d)) && extCount === 0) {
      return t('settingsPlayback.pausedBluetooth');
    }
    if (!deviceId && extCount === 0) {
      return t('settingsPlayback.waitingExternal');
    }
    return t('settingsPlayback.standby');
  }, [caps, deviceId, devices.data, exclusiveOn, exclusiveState, t]);

  const mixerBypassed = isBitPerfectBypassActive({
    bitPerfectAudio: exclusiveOn,
    supported: Boolean(supportsPlatformAudio && exclusiveSupported.data),
    exclusiveActive: Boolean(exclusiveState?.active),
    deviceId,
    devices: devices.data ?? [],
  });

  // In a Listen Together party every track change is a straight cut (state/player.ts, syncPartyMixing).
  const inParty = useParty((state) => !!state.code);
  const mixingHeld = mixerBypassed || inParty;
  // GRIFFIN: upstream BitChord-PC 8fd9fb60 + 1c2c3246: AutoMix has its own switch, and Crossfade greys out under it.
  const crossfadeHeld = mixingHeld || automix;

  const reloadForModeSwitch = () => {
    void import('@/state/player').then((m) => m.rebindAudioOutputMode());
  };

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('settings.playbackTitle')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <Toggle
            label={t('upNext.autoPlay')}
            detail={t('settingsPlayback.autoPlayDetail')}
            icon={<ListMusic size={18} />}
            checked={autoplay}
            onChange={setAutoplay}
          />
          <label
            className={`${settingsUi.controlRow} ${crossfadeHeld ? 'cursor-not-allowed opacity-50 hover:bg-transparent' : ''}`}
          >
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <AudioLines size={18} />
            </span>
            <span className={settingsUi.rowText}>
              <span>{t('upNext.crossfade')}</span>
              {mixerBypassed ? (
                <span className={settingsUi.rowDetail}>{t('settingsPlayback.crossfadeBitPerfect')}</span>
              ) : inParty ? (
                <span className={settingsUi.rowDetail}>{t('settingsPlayback.crossfadeParty')}</span>
              ) : (
                automix && <span className={settingsUi.rowDetail}>{t('settingsPlayback.crossfadeAutomix')}</span>
              )}
            </span>
            <Select<number>
              label={t('upNext.crossfade')}
              value={crossfadeSec}
              disabled={crossfadeHeld}
              options={CROSSFADE_CHOICES.map((seconds) => ({
                value: seconds,
                label: seconds === 0 ? t('common.off') : t('upNext.seconds', { count: seconds }),
              }))}
              onChange={setCrossfade}
            />
          </label>
          <Toggle
            label={t('upNext.automix')}
            detail={t('settingsPlayback.automixDetail')}
            icon={<AudioWaveform size={18} />}
            checked={automix}
            disabled={mixingHeld}
            onChange={(on) => (on ? automixWarning.turnOn() : setAutomix(false))}
          />
          {automixWarning.dialog}
          {automix && (
            <label
              className={`${settingsUi.controlRow} ${mixingHeld ? 'cursor-not-allowed opacity-50 hover:bg-transparent' : ''}`}
            >
              <span className={settingsUi.rowIcon} aria-hidden="true">
                <AudioWaveform size={18} />
              </span>
              <span className={settingsUi.rowText}>
                <span>{t('settingsPlayback.blendLength')}</span>
                {mixerBypassed ? (
                  <span className={settingsUi.rowDetail}>{t('settingsPlayback.blendResumeMixer')}</span>
                ) : (
                  inParty && <span className={settingsUi.rowDetail}>{t('settingsPlayback.blendResumeParty')}</span>
                )}
              </span>
              <Select
                label={t('settingsPlayback.blendLength')}
                value={automixBars}
                disabled={mixingHeld}
                options={AUTOMIX_BARS.map((bars) => ({ value: bars, label: t('settingsPlayback.upToBars', { bars }) }))}
                onChange={setAutomixBars}
              />
            </label>
          )}
          <Toggle
            label={t('settingsPlayback.nerdStatsLabel')}
            detail={t('settingsPlayback.nerdStatsDetail')}
            icon={<Gauge size={18} />}
            checked={showNerdStats}
            onChange={setShowNerdStats}
          />
          {/* GRIFFIN: apart from the stats above. It also decides whether songs are measured (griffin/lyricsSync/MeasureStats.tsx). */}
          <Toggle
            label={t('settingsPlayback.lyricsSyncStatsLabel')}
            detail={t('settingsPlayback.lyricsSyncStatsDetail')}
            icon={<Captions size={18} />}
            checked={showLyricsSyncStats}
            onChange={setShowLyricsSyncStats}
          />
          <Toggle
            label={t('settingsPlayback.syncSongLabel')}
            detail={t('settingsPlayback.syncSongDetail')}
            icon={<MonitorSmartphone size={18} />}
            checked={syncSong}
            onChange={setSyncSong}
          />
        </section>
        {automix && (
          <p className={`${settingsUi.footer} ${mixingHeld ? 'opacity-50' : ''}`}>
            {t('settingsPlayback.automixFooter')}
          </p>
        )}

        {supportsPlatformAudio && (
          <div className="mt-5">
            <h2 className={settingsUi.sectionHeader}>
              {t('settingsPlayback.bitPerfectHeader', { os: caps?.osName ?? t('settings.desktopTitle') })}
            </h2>
            <section className={settingsUi.group}>
              <Toggle
                label={t('settingsPlayback.passThroughLabel', { backend: caps?.backendLabel ?? t('settingsPlayback.exclusive') })}
                detail={t('settingsPlayback.passThroughDetail')}
                icon={<BitPerfectMark className="h-3 w-[18px]" />}
                checked={exclusiveOn}
                disabled={!exclusiveSupported.data}
                onChange={(on) => {
                  set.mutate({ bitPerfectAudio: on }, { onSuccess: reloadForModeSwitch });
                }}
              />

              {(exclusiveSupported.data || !caps?.supported) && (
                <>
                  {exclusiveSupported.data && (
                    <label className={settingsUi.controlRow}>
                      <span className={settingsUi.rowIcon} aria-hidden="true">
                        <Speaker size={18} />
                      </span>
                      <span className={settingsUi.rowLabel}>{t('settingsPlayback.outputDacLabel')}</span>
                      <Select<string>
                        label={t('settingsPlayback.outputDacLabel')}
                        value={deviceId ?? AUTO_EXTERNAL_VALUE}
                        options={deviceOptions}
                        onChange={(next) => {
                          const normalized = next === AUTO_EXTERNAL_VALUE ? null : next;
                          set.mutate({ bitPerfectDeviceId: normalized }, { onSuccess: reloadForModeSwitch });
                        }}
                      />
                    </label>
                  )}

                  <div className={settingsUi.controlRow}>
                    <span className={settingsUi.rowIcon} aria-hidden="true">
                      <RefreshCw size={18} />
                    </span>
                    <span className={settingsUi.rowLabel}>
                      <span className="block">{t('settingsPlayback.statusLabel')}</span>
                      <span className="mt-0.5 block type-caption-1 font-normal text-secondary">{activeSummary}</span>
                    </span>
                    {exclusiveSupported.data && (
                      <button
                        type="button"
                        className="cursor-pointer rounded-[6px] bg-quaternary px-2.5 py-1 type-caption-1 text-primary hover:brightness-125"
                        onClick={() => void devices.refetch()}
                      >
                        {t('aiLyrics.refresh')}
                      </button>
                    )}
                  </div>
                </>
              )}
            </section>
            <p className={settingsUi.footer}>{t('settingsPlayback.bitPerfectFooter')}</p>
          </div>
        )}
      </div>
    </div>
  );
}
