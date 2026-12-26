import { ChevronLeft, Minus, Plus } from 'lucide-react';
import { useState } from 'react';
import { MenuItem, MenuSeparator } from '@/components/Menu';
import { useT } from '@/i18n';
import {
  formatLyricsOffset,
  LYRICS_OFFSET_STEP_MS,
  MAX_LYRICS_OFFSET_MS,
  MIN_LYRICS_OFFSET_MS,
  useLyricsSettings,
} from '@/lyrics/settings';
import { isRemote, usePlayer } from '@/state/player';
import { MAX_MANUAL_MS } from './offsets';
import { clearManualOffset, setManualOffset, songRecord } from './store';
import { useAppliedOffset } from './useEffectiveOffset';

/** "+1.3", "-0.7", "0.0": for sentences, which bring their own unit. */
const seconds = (ms: number) => {
  const tenths = Math.round(ms / 100) || 0;
  return `${tenths > 0 ? '+' : ''}${(tenths / 10).toFixed(1)}`;
};

/** What the song menu shows beside the sheet's name: the value in force, or nothing at 0. */
export function useSyncMenuValue(trackId: string): string | null {
  const { ms } = useAppliedOffset(trackId);
  return ms !== 0 ? formatLyricsOffset(ms) : null;
}

/** Lyrics timing for this song or for all of them: a page of the player's three-dot menu. */
export function SyncSheet({ trackId, onBack }: { trackId: string; onBack: () => void }) {
  const t = useT();
  const { ms, globalMs, song, now } = useAppliedOffset(trackId);
  const setGlobalMs = useLyricsSettings((s) => s.setOffsetMs);
  const playing = usePlayer((s) => s.nowPlaying?.videoId === trackId);
  const remote = isRemote();
  // A song's value is set by ear, so only for the song this computer is playing.
  const canSetSong = playing && !remote;
  const [picked, setPicked] = useState<'song' | 'global'>(canSetSong ? 'song' : 'global');
  const tab = canSetSong ? picked : 'global';

  const manual = song.source === 'manual' ? songRecord(trackId)?.manual : undefined;
  // The slider's middle: the base of an accepted proposal, while it applies.
  const middle = manual && song.notice !== 'otherLyrics' ? manual.baseMs : 0;
  const setSongMs = (value: number) => setManualOffset(trackId, value, now);

  const notice = remote
    ? t('lyricsSync.remoteGlobalOnly')
    : tab === 'song' && song.notice
      ? t(song.notice === 'otherLyrics' ? 'lyricsSync.setForOtherLyrics' : 'lyricsSync.setForOtherAudio', {
          value: seconds(song.songMs),
        })
      : null;
  const layers = [
    song.songMs !== 0 && t('lyricsSync.songLayer', { value: seconds(song.songMs) }),
    globalMs !== 0 && t('lyricsSync.globalLayer', { value: seconds(globalMs) }),
  ].filter(Boolean);

  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        {t('common.back')}
      </MenuItem>
      <MenuSeparator />
      <div className="px-2.5 pt-1 pb-2">
        <div className="type-[700_15px/19px] text-primary">{t('trackMenu.lyricsOffset')}</div>
        <p className="mt-0.5 type-caption-1 text-secondary">{t('trackMenu.lyricsOffsetHint')}</p>

        <div role="tablist" aria-label={t('lyricsSync.tabsLabel')} className="mt-2.5 flex gap-0.5 rounded-pill bg-quinary p-0.5">
          {(['song', 'global'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              disabled={id === 'song' && !canSetSong}
              className={`flex-1 rounded-pill py-1 type-caption-1 font-medium transition-colors disabled:text-primary/35 ${
                tab === id ? 'bg-quaternary text-primary' : 'text-secondary enabled:hover:text-primary'
              }`}
              onClick={() => setPicked(id)}
            >
              {t(id === 'song' ? 'lyricsSync.tabSong' : 'lyricsSync.tabGlobal')}
            </button>
          ))}
        </div>

        {tab === 'song' ? (
          <OffsetSlider
            value={Math.round(song.songMs / LYRICS_OFFSET_STEP_MS) * LYRICS_OFFSET_STEP_MS || 0}
            min={middle - MAX_MANUAL_MS}
            max={middle + MAX_MANUAL_MS}
            onChange={setSongMs}
            source={manual ? t('lyricsSync.setByHand') : null}
          />
        ) : (
          <OffsetSlider value={globalMs} min={MIN_LYRICS_OFFSET_MS} max={MAX_LYRICS_OFFSET_MS} onChange={setGlobalMs} />
        )}

        <p className="mt-2 text-center type-caption-1 tabular-nums text-secondary" data-testid="lyrics-sync-applied">
          {t('lyricsSync.applied', { value: seconds(ms) })}
          {layers.length > 0 && ` (${layers.join(' · ')})`}
        </p>
        {notice && (
          <p className="mt-1 text-center type-caption-1 text-secondary" data-testid="lyrics-sync-notice">
            {notice}
          </p>
        )}

        <div className="mt-1.5 flex justify-center">
          {tab === 'global' ? (
            <SheetButton disabled={globalMs === 0} onClick={() => setGlobalMs(0)}>
              {t('common.reset')}
            </SheetButton>
          ) : (
            // Not the same as putting the slider at 0, which is a value of its own.
            manual && <SheetButton onClick={() => clearManualOffset(trackId)}>{t('lyricsSync.clearManual')}</SheetButton>
          )}
        </div>
      </div>
    </>
  );
}

function SheetButton({ disabled = false, onClick, children }: { disabled?: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={`rounded-pill px-4 py-1.5 type-caption-1 font-medium transition-colors ${
        disabled ? 'cursor-default text-primary/35' : 'cursor-pointer text-primary/85 hover:bg-quinary'
      }`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function OffsetSlider({
  value,
  min,
  max,
  onChange,
  source = null,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (ms: number) => void;
  /** Where the value comes from, beside it. */
  source?: string | null;
}) {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  const change = (ms: number) => onChange(Math.max(min, Math.min(max, ms)));

  const updateFromClientX = (clientX: number, rect: DOMRect) => {
    if (rect.width <= 0) return;
    const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    change(Math.round((min + f * (max - min)) / LYRICS_OFFSET_STEP_MS) * LYRICS_OFFSET_STEP_MS);
  };
  const keys: Record<string, number> = {
    ArrowLeft: value - LYRICS_OFFSET_STEP_MS,
    ArrowRight: value + LYRICS_OFFSET_STEP_MS,
    Home: min,
    End: max,
  };

  return (
    <div className="mt-2 rounded-[14px] bg-quinary px-2.5 py-3 text-center">
      <div className="flex items-baseline justify-center gap-1.5">
        <span className="type-[600_21px/26px] tabular-nums text-primary" data-testid="lyrics-offset-readout">
          {formatLyricsOffset(value)}
        </span>
        {source && (
          <span className="type-caption-1 text-secondary" data-testid="lyrics-sync-source">
            {source}
          </span>
        )}
      </div>
      <div className="mt-2.5 flex items-center gap-1.5">
        <button
          type="button"
          className="grid size-7 flex-none place-items-center rounded-full text-primary/85 transition-colors hover:bg-quaternary disabled:opacity-25"
          aria-label={t('trackMenu.lyricsOffsetDecrease')}
          disabled={value <= min}
          onClick={() => change(value - LYRICS_OFFSET_STEP_MS)}
        >
          <Minus size={14} strokeWidth={2.2} />
        </button>
        <div
          role="slider"
          tabIndex={0}
          aria-label={t('trackMenu.lyricsOffset')}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={value}
          aria-valuetext={formatLyricsOffset(value)}
          data-dragging={dragging || undefined}
          className="group/offset flex h-7 flex-1 cursor-pointer touch-none items-center outline-none"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture?.(e.pointerId);
            setDragging(true);
            updateFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
          }}
          onPointerMove={(e) => {
            if (dragging) updateFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
          }}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onKeyDown={(e) => {
            const next = keys[e.key];
            if (next === undefined) return;
            e.stopPropagation();
            e.preventDefault();
            change(next);
          }}
        >
          <div className="relative h-1.5 w-full overflow-hidden rounded-pill bg-quaternary transition-[height] duration-120 ease-out group-hover/offset:h-2.5 group-data-dragging/offset:h-2.5">
            <div
              className="h-full rounded-pill bg-primary/90"
              style={{ width: `${Math.max(4, Math.min(100, ((value - min) / (max - min)) * 100))}%` }}
            />
          </div>
        </div>
        <button
          type="button"
          className="grid size-7 flex-none place-items-center rounded-full text-primary/85 transition-colors hover:bg-quaternary disabled:opacity-25"
          aria-label={t('trackMenu.lyricsOffsetIncrease')}
          disabled={value >= max}
          onClick={() => change(value + LYRICS_OFFSET_STEP_MS)}
        >
          <Plus size={14} strokeWidth={2.2} />
        </button>
      </div>
    </div>
  );
}
