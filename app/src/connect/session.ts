import { create } from 'zustand';
import {
  isPortable,
  QUEUE_AHEAD,
  QUEUE_BEHIND,
  type ConnectAddon,
  type ConnectDevice,
  type ConnectEvent,
  type ConnectSnapshot,
  type ConnectTrack,
  type Control,
  type Load,
  type LyricsAnswer,
  type WireLyricLine,
  type Repeat,
  type SessionMessage,
  type State,
} from '@bitchord/shared/connect';
import { addonName, addonsEditor, duplicateOf, ensureAddonsLoaded, identifyAddon, useAddons } from '@/addons/store';
import { applyRemoteLike, onLocalLike } from '@/data/music/queries';
import type { LyricLine } from '@/lyrics/model';
import { setPeerLyrics, sharedResult, type LyricsResult, type LyricsTrack } from '@/lyrics/repository';
import type { LyricsSourceId } from '@/lyrics/sources';
import type { Track } from '@/data/music/types';
import { desktop } from '@/desktop';
// GRIFFIN: i18n
import { t as i18nT } from '@/i18n';
import { asEntry, type QueueEntry, type QueueSource } from '@/playback/queue/timeline';
import { trackLog } from '@/playback/trackLog';
import { connectPlayer, getAudio, getPlayhead, inParty, setRemoteHooks, usePlayer } from '@/state/player';
import { toast } from '@/state/toast';

/**
 * BitChord Connect in the page: phones running BitChord on this network
 * (found and kept connected by the desktop's main process, connect/manager.ts),
 * and what this computer does with them.
 *
 * Two directions, as Spotify does it:
 *
 * - **A phone sends its music here.** It arrives as a Load: this computer plays
 *   the queue from the phone's place and publishes its State and Queue, which
 *   the phone shows as its own (the phone is then this computer's remote).
 * - **This computer sends its music to a phone** ([transferTo]). This computer
 *   goes quiet and becomes the remote: [useConnect]'s `remote` is that phone,
 *   the player pill shows the phone's track, and its buttons are Controls.
 *   [takeBack] brings the music home at the phone's place.
 *
 * Only YouTube tracks travel to here: a phone's local file is not something
 * this computer can open, so those are left out of the queue it plays.
 */

interface ConnectState {
  snapshot: ConnectSnapshot | null;
  /** The phone this computer is the remote of; null while it plays here. */
  remote: string | null;
}

export const useConnect = create<ConnectState>()(() => ({ snapshot: null, remote: null }));

export const connectAvailable = () => !!desktop?.connect;

const PHONE_SOURCE = (name: string): QueueSource => ({ title: name, type: 'other' });

/** The phone this computer plays for, when one sent its music here. */
let servingFor: string | null = null;
/** Where the last Queue published starts in the local queue. */
let windowStart = 0;

/**
 * GRIFFIN: upstream BitChord-PC 561897b0: a phone that starts playing by itself stops the music here.
 * What each connected phone last said: whether it plays (null until it says so), and until when its word
 * may still be about the music that just went to it or came from it.
 */
const phones = new Map<string, { since: number; playing: boolean | null; unsettledUntil: number }>();
const SETTLE_MS = 2_000;

function phoneOf(id: string) {
  let phone = phones.get(id);
  if (!phone) phones.set(id, (phone = { since: Date.now(), playing: null, unsettledUntil: 0 }));
  return phone;
}

function notePhones({ devices }: ConnectSnapshot) {
  const here = new Set(devices.filter((d) => d.connected).map((d) => d.id));
  here.forEach(phoneOf);
  for (const id of phones.keys()) if (!here.has(id)) phones.delete(id);
}

/** What [id] says next may still be about music it is giving up. */
const unsettle = (id: string) => void (phoneOf(id).unsettledUntil = Date.now() + SETTLE_MS);

/** Tells [id] to stop. */
function release(id: string) {
  unsettle(id);
  void send(id, { t: 'release', stop: true });
}

function phoneSaid(id: string, state: State) {
  const phone = phoneOf(id);
  const { playing: before, since, unsettledUntil } = phone;
  const now = Date.now();
  const playing = state.active && state.playing;
  // Not noted either: still playing once this is over, it has started.
  if (playing && now < unsettledUntil) return;
  phone.playing = playing;
  // It handed its music over, and has stopped: what it plays next is its own.
  if (!playing && servingFor === id) phone.unsettledUntil = 0;
  // Just connected and playing already: both were left on.
  if (!playing || before || (before === null && now - since < SETTLE_MS)) return;
  // A party goes on by itself: stopped, it would start again.
  if (useConnect.getState().remote || inParty()) return;
  if (servingFor === id) servingFor = null;
  const { status } = usePlayer.getState();
  if (status === 'playing' || status === 'loading' || status === 'buffering') connectPlayer.pause();
}

// ---- Conversions -------------------------------------------------------------------------

export function toTrack(t: ConnectTrack): Track {
  return {
    videoId: t.id,
    title: t.title,
    artists: t.artist ? [{ name: t.artist, id: t.artistId ?? null }] : [],
    album: t.album ? { name: t.album, id: t.albumId ?? null } : null,
    durationSec: t.durationMs ? Math.round(t.durationMs / 1000) : null,
    // GRIFFIN: preserve unknown explicit flag as null/undefined across Connect session mapping (A4).
    explicit: typeof t.explicit === 'boolean' ? t.explicit : null,
    thumbnail: t.thumbnail ?? null,
    index: null,
    plays: null,
  };
}

export function fromTrack(t: Track): ConnectTrack {
  return {
    id: t.videoId,
    title: t.title,
    artist: t.artists.map((a) => a.name).join(', '),
    artistId: t.artists[0]?.id ?? undefined,
    album: t.album?.name,
    albumId: t.album?.id ?? undefined,
    durationMs: t.durationSec ? t.durationSec * 1000 : undefined,
    thumbnail: t.thumbnail ?? undefined,
    // GRIFFIN: omit unknown explicit (null) as undefined for ConnectTrack (A4).
    explicit: typeof t.explicit === 'boolean' ? t.explicit : undefined,
  };
}

/** A queue's portable tracks and where [index] lands among them; -1 when it is itself left out. */
function portable(tracks: ConnectTrack[], index: number): { tracks: ConnectTrack[]; index: number } {
  const out: ConnectTrack[] = [];
  let at = -1;
  tracks.forEach((t, i) => {
    if (!isPortable(t.id)) return;
    if (i === index) at = out.length;
    out.push(t);
  });
  return { tracks: out, index: at };
}

// ---- Devices --------------------------------------------------------------------------

export function deviceOf(id: string | null): ConnectDevice | null {
  if (!id) return null;
  return useConnect.getState().snapshot?.devices.find((d) => d.id === id) ?? null;
}

/** A phone's playhead now, run on from its last report. */
export function positionMsOf(device: ConnectDevice | null): number {
  const s = device?.state;
  if (!s) return 0;
  if (!s.playing || s.buffering) return s.positionMs;
  const ran = (Date.now() - device.stateAt) * (s.rate ?? 1);
  return s.durationMs > 0 ? Math.min(s.positionMs + ran, s.durationMs) : s.positionMs + ran;
}

function send(id: string, message: SessionMessage) {
  return desktop?.connect?.send(id, message) ?? Promise.resolve(false);
}

const connected = () => useConnect.getState().snapshot?.devices.filter((d) => d.connected) ?? [];

// ---- This computer sending its music to a phone --------------------------------------------

/** GRIFFIN: the choices of who plays, numbered, and the last one carried out: an earlier one that arrives after it is undone. */
let chosen = 0;
let settled = 0;

/** GRIFFIN: a queue and the place in it. */
interface Playing {
  queue: QueueEntry[];
  index: number;
  sec: number;
  playing: boolean;
}
/** GRIFFIN: what a phone was given to play, until it says that it plays: what comes back if it never does. */
let given: (Playing & { before: (string | undefined)[] }) | null = null;

/** GRIFFIN: a phone reports its song. One it had [before] what it was given says nothing yet, any other that it has moved on. */
function heardFrom({ track, buffering }: State) {
  if (!given || !track) return;
  if (track.id !== given.queue[given.index]!.track.videoId && given.before.includes(track.id)) return;
  given = buffering ? { ...given, before: [] } : null;
}

/** GRIFFIN: what plays now, here or on the phone this computer is the remote of. Null when it can't be sent on. */
function playingNow(): Playing | null {
  if (given) return given;
  const { queue, index, status } = usePlayer.getState();
  const now = { sec: getPlayhead()?.sec ?? 0, playing: status === 'playing' || status === 'loading' || status === 'buffering' };
  const from = deviceOf(useConnect.getState().remote);
  if (!from) return { queue, index, ...now };
  // The song the phone shows, which the rows mirrored here may not be at yet.
  const there = playableOf(from);
  return there && { queue: phoneRows(there.tracks, from), index: there.index, ...now };
}

const phoneRows = (tracks: ConnectTrack[], device: ConnectDevice) =>
  tracks.map((t) => asEntry(toTrack(t), 'context', PHONE_SOURCE(device.name)));

/** Hands what plays here to [id] and becomes its remote. */
export async function transferTo(id: string) {
  const { queue, index, repeat } = usePlayer.getState();
  const device = deviceOf(id);
  if (!device?.connected) return;
  const choice = ++chosen;
  if (useConnect.getState().remote === id) {
    // GRIFFIN: it plays there already: a phone still being sent the music comes too late.
    settled = choice;
    return;
  }
  if (!given && (index < 0 || !queue[index])) {
    // Nothing here to send: just become its remote.
    settled = choice;
    enterRemote(id);
    return;
  }
  const now = playingNow();
  if (!now) return toast(i18nT('devices.cantPlayOn', { name: device.name }));
  const { tracks, index: at } = windowOf(now.queue.map((e) => e.track), now.index);
  const load: Load = { t: 'load', tracks, index: at, positionMs: Math.round(now.sec * 1000), playing: now.playing, repeat };
  const reached = await send(id, load);
  if (choice < settled) {
    if (reached && useConnect.getState().remote !== id) release(id);
    return;
  }
  // Sent only says it was written out: the phone may have left meanwhile, and there is nothing to control then.
  if (!reached || !deviceOf(id)?.connected) return toast(i18nT('devices.couldntReach', { name: device.name }));
  settled = choice;
  connectPlayer.pause();
  servingFor = null;
  given = { ...now, before: [deviceOf(id)?.state?.track?.id] };
  enterRemote(id);
}

/** This computer's own settings while it mirrors a phone, to put back after. */
let localSettings: { volume: number; muted: boolean; repeat: Repeat; shuffle: boolean } | null = null;

/**
 * GRIFFIN: upstream BitChord-PC 561897b0: a phone has no mute of its own: muted from here, its volume is 0.
 * The level it was last heard at is what comes back; [mutedAt] is when it was muted from here.
 */
let phoneLevel: number | null = null;
let mutedAt: number | null = null;
/** What a phone found silent is turned up to: its whole volume could be far too loud. */
const UNKNOWN_LEVEL = 0.3;

/** The volume and mute to show for a phone at [reported]: undefined until it has said, which is no level to come back to. */
function volumeOf(reported: number | undefined) {
  if (reported === undefined) return { volume: phoneLevel ?? 1, muted: mutedAt !== null };
  if (reported > 0) {
    // One said before it heard of the mute doesn't end it.
    if (mutedAt !== null && Date.now() - mutedAt < SETTLE_MS) return { volume: (phoneLevel ??= reported), muted: true };
    mutedAt = null;
    phoneLevel = reported;
  }
  return mutedAt === null ? { volume: reported, muted: false } : { volume: phoneLevel ?? UNKNOWN_LEVEL, muted: true };
}

function enterRemote(id: string) {
  const before = useConnect.getState().remote;
  if (before !== id) phoneLevel = mutedAt = null; // GRIFFIN
  if (!before) {
    const { volume, muted, repeat, shuffle } = usePlayer.getState();
    localSettings = { volume, muted, repeat, shuffle };
  } else if (before !== id) {
    // GRIFFIN: the music moved from one phone to another.
    release(before);
  }
  useConnect.setState({ remote: id });
  connectPlayer.handOver(); // GRIFFIN
  mirror(id);
}

/**
 * GRIFFIN: what a phone plays, as this computer would load it: its queue, or the song alone when
 * the queue it sent isn't there yet or is still at another song. Null when it can't play here.
 */
function playableOf(device: ConnectDevice): ReturnType<typeof portable> | null {
  const { queue, state } = device;
  const now = state?.track;
  const row = queue?.tracks[queue.index];
  const here = queue && row && (!now || row.id === now.id) ? portable(queue.tracks, queue.index) : portable(now ? [now] : [], 0);
  return here.index < 0 ? null : here;
}

/**
 * Stops being a phone's remote. The phone's queue is put on this computer at
 * the phone's place either way, so the player is never left showing a track
 * its audio isn't holding; [play] starts it (the listener chose this computer).
 * GRIFFIN: [refusedBy]: the phone's name, when it can't play a song.
 */
function leaveRemote(play: boolean, refusedBy?: string) {
  const id = useConnect.getState().remote;
  if (!id) return;
  const device = deviceOf(id);
  useConnect.setState({ remote: null });
  if (localSettings) connectPlayer.restoreSettings(localSettings);
  localSettings = null;
  phoneLevel = mutedAt = null; // GRIFFIN
  if (given) {
    // GRIFFIN: the phone never got to play it.
    const { queue, index, sec } = given;
    given = null;
    void connectPlayer.putBack(queue, index, sec, play);
    return;
  }
  const here = device && playableOf(device);
  if (!device || !here) {
    // GRIFFIN: its song can't play here: none is shown, or Play would start another. The rows that can are left to pick from.
    const rest = device ? phoneRows(portable(device.queue?.tracks ?? [], -1).tracks, device) : [];
    usePlayer.setState({ queue: rest, index: -1, nowPlaying: null, status: 'idle' });
    if (device?.state?.track) toast(refusedBy ? i18nT('devices.cantPlayEither', { name: refusedBy }) : i18nT('devices.cantPlayHere'));
    return;
  }
  void connectPlayer.load(here.tracks.map(toTrack), here.index, positionMsOf(device) / 1000, play, PHONE_SOURCE(device.name));
}

/** Shows the phone's playback on this computer's player. */
function mirror(id: string) {
  const device = deviceOf(id);
  if (!device || useConnect.getState().remote !== id) return;
  const state = device.state;
  const queue = device.queue;
  const tracks = queue?.tracks.map(toTrack) ?? (state?.track ? [toTrack(state.track)] : []);
  const index = queue ? queue.index : tracks.length ? 0 : -1;
  const track = state?.track;
  connectPlayer.mirror({
    queue: tracks,
    index,
    nowPlaying: track
      ? {
          videoId: track.id,
          title: track.title,
          artist: track.artist ?? '',
          artworkUrl: track.thumbnail ?? null,
          durationSec: Math.round((state?.durationMs || track.durationMs || 0) / 1000),
          streamInfo: null,
          stream: null,
        }
      : null,
    status: !state ? 'paused' : state.buffering ? 'buffering' : state.playing ? 'playing' : 'paused',
    ...volumeOf(state?.volume), // GRIFFIN
    repeat: state?.repeat ?? 'off',
    shuffle: !!state?.shuffle,
    source: PHONE_SOURCE(device.name),
  });
}

/** The music back on this computer, at the phone's place. */
export function takeBack() {
  const id = useConnect.getState().remote;
  if (!id) {
    settled = ++chosen; // GRIFFIN: it plays here already, as in transferTo.
    return;
  }
  const device = deviceOf(id);
  // GRIFFIN: a song that can't play here goes on where it is.
  if (!given && device?.state?.track && !playableOf(device)) return toast(i18nT('devices.cantPlayHere'));
  settled = ++chosen; // GRIFFIN
  release(id);
  leaveRemote(given?.playing ?? device?.state?.playing ?? true);
}

/** A Control to the phone this computer is the remote of. */
export function control(action: Control['action'], extra: Omit<Control, 't' | 'action'> = {}) {
  const id = useConnect.getState().remote;
  if (id) void send(id, { t: 'control', action, ...extra });
}

function windowOf(tracks: Track[], index: number): { tracks: ConnectTrack[]; index: number } {
  const start = Math.max(0, index - QUEUE_BEHIND);
  const end = Math.min(tracks.length, index + QUEUE_AHEAD + 1);
  return { tracks: tracks.slice(start, end).map(fromTrack), index: index - start };
}

// ---- A phone sending its music here ------------------------------------------------------------

function onLoad(from: string, load: Load) {
  const device = deviceOf(from);
  const { tracks, index } = portable(load.tracks, load.index);
  if (index < 0) {
    void send(from, { t: 'error', code: 'unplayable' });
    return;
  }
  settled = ++chosen; // GRIFFIN: a phone still being sent the music here comes too late.
  if (useConnect.getState().remote) {
    useConnect.setState({ remote: null });
    if (localSettings) connectPlayer.restoreSettings(localSettings);
    localSettings = null;
    given = null; // GRIFFIN
  }
  servingFor = from;
  unsettle(from); // GRIFFIN: it still plays until it hears that this computer does.
  phoneOf(from).playing = false;
  if (load.repeat) usePlayer.setState({ repeat: load.repeat });
  void connectPlayer
    .load(tracks.map(toTrack), index, load.positionMs / 1000, load.playing, PHONE_SOURCE(device?.name ?? i18nT('devices.yourPhone')))
    .then(() => publish(true));
  if (device) toast(i18nT('devices.playingHereFrom', { name: device.name }));
}

function onControl(message: Control) {
  const player = usePlayer.getState();
  switch (message.action) {
    case 'play':
      if (player.status !== 'playing') player.togglePlay();
      break;
    case 'pause':
    case 'stop':
      connectPlayer.pause();
      break;
    case 'seek':
      if (message.positionMs !== undefined) connectPlayer.seekTo(message.positionMs / 1000);
      break;
    case 'next':
      player.next();
      break;
    case 'previous':
      player.previous();
      break;
    case 'jump': {
      const wanted = message.index !== undefined ? windowStart + message.index : -1;
      const at =
        player.queue[wanted]?.track.videoId === message.id ? wanted : player.queue.findIndex((e) => e.track.videoId === message.id);
      if (at >= 0) void connectPlayer.startAt(at);
      break;
    }
    case 'volume':
      if (message.volume !== undefined) player.setVolume(message.volume);
      break;
    case 'repeat':
      if (message.repeat) usePlayer.setState({ repeat: message.repeat });
      break;
    case 'autoplay':
      if (message.autoplay !== undefined && message.autoplay !== player.autoplay) player.setAutoplay(message.autoplay);
      break;
    case 'shuffle':
      // The flag alone: the phone's new order arrives as its Queue.
      if (message.shuffle !== undefined) usePlayer.setState({ shuffle: message.shuffle });
      break;
  }
  // Soon after, so a seek lands on the other bar at once; the 250 ms check catches a slow one.
  setTimeout(() => publish(true), 80);
}

/** The phone's queue changed while this computer plays it: what comes next follows. */
function onQueue(from: string, tracks: ConnectTrack[], index: number) {
  if (servingFor !== from || useConnect.getState().remote) return;
  const { queue, index: here } = usePlayer.getState();
  const playing = queue[here]?.track.videoId;
  if (!playing || tracks[index]?.id !== playing) return;
  const upcoming = tracks.slice(index + 1).filter((t) => isPortable(t.id));
  const device = deviceOf(from);
  connectPlayer.setUpcoming(upcoming.map(toTrack), PHONE_SOURCE(device?.name ?? i18nT('devices.yourPhone')));
}

// ---- Publishing this computer's playback ---------------------------------------------------

let lastSent: State | null = null;
let lastSentAt = 0;
let lastQueueKey = '';
let lastQueueRef: unknown = null;
let lastQueueIndex = -1;

function snapshotState(): State {
  const { nowPlaying, status, volume, muted, repeat, shuffle } = usePlayer.getState();
  const remote = useConnect.getState().remote;
  const head = getPlayhead();
  return {
    t: 'state',
    active: !remote && !!nowPlaying,
    playing: !remote && (status === 'playing' || status === 'loading' || status === 'buffering'),
    buffering: status === 'loading' || status === 'buffering',
    ended: false,
    track: nowPlaying
      ? {
          id: nowPlaying.videoId,
          title: nowPlaying.title,
          artist: nowPlaying.artist,
          thumbnail: nowPlaying.artworkUrl ?? undefined,
          durationMs: nowPlaying.durationSec > 0 ? nowPlaying.durationSec * 1000 : undefined,
        }
      : undefined,
    positionMs: Math.round((head?.sec ?? 0) * 1000),
    durationMs: nowPlaying?.durationSec ? nowPlaying.durationSec * 1000 : 0,
    volume: muted ? 0 : volume,
    repeat: repeat as Repeat,
    shuffle,
    rate: remote ? 1 : (getAudio()?.playbackRate ?? 1),
  };
}

/** How often the playhead is compared with what the phone was last told, and how far it may stray. */
const PUBLISH_TICK_MS = 250;
const DRIFT_MS = 250;

function publish(force = false) {
  const peers = connected();
  if (!peers.length) return;
  const now = Date.now();
  const state = snapshotState();
  const prev = lastSent;
  const expected = prev ? (prev.playing && !prev.buffering ? prev.positionMs + (now - lastSentAt) * (prev.rate ?? 1) : prev.positionMs) : 0;
  const same =
    prev &&
    JSON.stringify({ ...prev, positionMs: 0 }) === JSON.stringify({ ...state, positionMs: 0 }) &&
    Math.abs(expected - state.positionMs) <= DRIFT_MS &&
    now - lastSentAt < 15_000;
  if (force || !same) {
    lastSent = state;
    lastSentAt = now;
    for (const peer of peers) void send(peer.id, state);
  }
  if (useConnect.getState().remote) return;
  const { queue, index } = usePlayer.getState();
  if (index < 0) return;
  // Checked four times a second for the playhead; the queue only needs work when it moved.
  if (!force && queue === lastQueueRef && index === lastQueueIndex) return;
  lastQueueRef = queue;
  lastQueueIndex = index;
  const window = windowOf(
    queue.map((e) => e.track),
    index,
  );
  const key = window.tracks.map((t) => t.id).join(',') + `@${window.index}`;
  if (key !== lastQueueKey || force) {
    lastQueueKey = key;
    windowStart = Math.max(0, index - QUEUE_BEHIND);
    for (const peer of peers) void send(peer.id, { t: 'queue', tracks: window.tracks, index: window.index });
  }
}

// ---- Addons across devices ------------------------------------------------------------------

/** What this computer offers a phone that asks: its addons, by URL. */
function localAddons(): ConnectAddon[] {
  return useAddons.getState().sources.map((s) => ({ url: s.baseUrl, name: addonName(s), kind: 'addon' }));
}

/** Installs a phone's addon here; the auth service gives this computer a token of its own. */
export async function installAddon(addon: ConnectAddon) {
  if (addon.kind === 'module') return toast(i18nT('devices.addonPhoneOnly', { name: addon.name }));
  await ensureAddonsLoaded();
  const duplicate = duplicateOf(addon.url);
  if (duplicate) return toast(i18nT('devices.addonAlreadyHere', { name: addonName(duplicate) }));
  try {
    const source = await identifyAddon(addon.url);
    addonsEditor.add(source);
    toast(i18nT('settingsAddons.addedToast', { name: addonName(source) }));
  } catch (error) {
    toast(i18nT('devices.couldntAddAddon', { name: addon.name, error: error instanceof Error ? error.message : String(error) }));
  }
}

export const hasAddon = (url: string) => !!duplicateOf(url);

// ---- Start --------------------------------------------------------------------------------------

function onEvent(event: ConnectEvent) {
  if (event.kind === 'snapshot') {
    notePhones(event.snapshot); // GRIFFIN
    const remote = useConnect.getState().remote;
    // The phone this computer was the remote of left the network: the music
    // stays where it was, and this computer stops pretending to drive it.
    const stillThere = !remote || event.snapshot.devices.some((d) => d.id === remote && d.connected);
    if (!stillThere) leaveRemote(false);
    useConnect.setState({ snapshot: event.snapshot });
    if (servingFor && !event.snapshot.devices.some((d) => d.id === servingFor && d.connected)) servingFor = null;
    return;
  }
  const { from, message } = event;
  // State and queue frames update the device in place, so the pill moves without waiting for a snapshot.
  if (message.t === 'state' || message.t === 'queue') {
    useConnect.setState((s) => ({
      snapshot: s.snapshot && {
        ...s.snapshot,
        devices: s.snapshot.devices.map((d) =>
          d.id !== from ? d : message.t === 'state' ? { ...d, state: message, stateAt: Date.now() } : { ...d, queue: message },
        ),
      },
    }));
    if (useConnect.getState().remote === from) {
      if (message.t === 'state') heardFrom(message); // GRIFFIN
      mirror(from);
    }
    if (message.t === 'state') phoneSaid(from, message); // GRIFFIN
  }
  switch (message.t) {
    case 'load':
      return onLoad(from, message);
    case 'control':
      return onControl(message);
    case 'queue':
      return onQueue(from, message.tracks, message.index);
    case 'release':
      if (servingFor === from) {
        servingFor = null;
        connectPlayer.pause();
      }
      return;
    case 'lyrics':
      lyricsWaiting.get(message.id)?.(message);
      return;
    case 'favorite':
      if (isPortable(message.id)) applyRemoteLike(message.id, message.liked);
      return;
    case 'addonsRequest':
      void ensureAddonsLoaded().then(() => send(from, { t: 'addons', addons: localAddons() }));
      return;
    case 'error':
      if (message.code === 'unplayable' && useConnect.getState().remote === from) {
        // GRIFFIN: as when it leaves: the song shown is the one Play starts. Said first: that it can't play here either says both.
        const name = deviceOf(from)?.name ?? i18nT('devices.thePhone');
        toast(i18nT('devices.cantPlayOn', { name }));
        leaveRemote(false, name);
      }
      return;
    default:
      return;
  }
}

/** Mounted once, in the desktop app only. */
// ---- Lyrics: the phone looks them up, this computer asks it ----------------------------

/** How long a lookup waits on the phone before asking the lyrics servers itself. */
const LYRICS_WAIT_MS = 12_000;
const lyricsWaiting = new Map<string, (answer: LyricsAnswer) => void>();

function fromWire(l: WireLyricLine): LyricLine {
  return {
    timeMs: l.timeMs,
    text: l.text,
    words: (l.words ?? []).map((w) => ({ startMs: w.startMs, endMs: w.endMs, text: w.text, syllables: w.syllables ?? [] })),
    // The phone leaves nulls out of what it sends.
    sungUntilMs: l.sungUntilMs ?? null,
    background: l.background ? fromWire(l.background) : null,
    alignment: l.alignment === 'end' ? 'end' : 'start',
  };
}

/** The phone to ask: the one being driven, else any connected one. */
function lyricsPeer(): string | null {
  const devices = connected();
  const remote = useConnect.getState().remote;
  return devices.find((d) => d.id === remote)?.id ?? devices[0]?.id ?? null;
}

function askPhoneForLyrics(track: LyricsTrack): Promise<LyricsResult | null | undefined> {
  const peer = lyricsPeer();
  if (!peer || !isPortable(track.videoId)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const done = (value: LyricsResult | null | undefined) => {
      clearTimeout(timer);
      if (lyricsWaiting.get(track.videoId) === listener) lyricsWaiting.delete(track.videoId);
      resolve(value);
    };
    const listener = (answer: LyricsAnswer) => {
      if (!answer.found || !answer.lines?.length) return done(null);
      const source = (answer.source ?? 'phone') as LyricsSourceId;
      done({ ...sharedResult(source, answer.label ?? 'Phone', answer.lines.map(fromWire)), timingSuspect: 'timingSuspect' in answer && answer.timingSuspect === true }); // GRIFFIN: the phone's own doubt
    };
    const timer = setTimeout(() => done(undefined), LYRICS_WAIT_MS);
    lyricsWaiting.set(track.videoId, listener);
    void send(peer, {
      t: 'lyricsRequest',
      id: track.videoId,
      title: track.title,
      artist: track.artist,
      durationMs: track.durationMs,
      album: track.album,
    }).then((sent) => {
      if (!sent) done(undefined);
    });
  });
}

export function startConnect(): () => void {
  const api = desktop?.connect;
  if (!api) return () => {};
  void api.snapshot().then((snapshot) => {
    if (!snapshot) return;
    notePhones(snapshot); // GRIFFIN
    useConnect.setState({ snapshot });
  });
  const off = api.onEvent(onEvent);
  // A star tapped here repaints the phone's at once.
  const offLike = onLocalLike((id, liked) => {
    if (!isPortable(id)) return;
    for (const peer of connected()) void send(peer.id, { t: 'favorite', id, liked });
  });
  setPeerLyrics(askPhoneForLyrics);
  const timer = setInterval(() => publish(false), PUBLISH_TICK_MS);
  const unsubscribe = usePlayer.subscribe((s, before) => {
    // A track change (an automix or crossfade handing over included) goes out at once, playhead and all.
    if (s.nowPlaying?.videoId !== before.nowPlaying?.videoId || s.status !== before.status || s.queue !== before.queue) publish(false);
    // AutoPlay is one setting across both devices; the phone ignores an echo of its own value.
    if (s.autoplay !== before.autoplay) {
      // GRIFFIN: as setAutoplay does with the queue shown.
      if (given && !s.autoplay) given = { ...given, queue: given.queue.filter((e, i) => i <= given!.index || e.tier !== 'autoplay') };
      for (const peer of connected()) void send(peer.id, { t: 'control', action: 'autoplay', autoplay: s.autoplay });
    }
  });
  const phone = () => deviceOf(useConnect.getState().remote);
  setRemoteHooks({
    active: () => useConnect.getState().remote !== null,
    playTracks(tracks, startIndex, startSec = 0) {
      const remote = useConnect.getState().remote;
      if (!remote) return false;
      const { tracks: sent, index } = windowOf(tracks, startIndex);
      if (given) {
        // GRIFFIN: picked before the phone played what it was given: this comes back instead.
        const from = PHONE_SOURCE(phone()?.name ?? i18nT('devices.yourPhone'));
        const before = [...given.before, given.queue[given.index]!.track.videoId, phone()?.state?.track?.id];
        given = { queue: tracks.map((t) => asEntry(t, 'context', from)), index: startIndex, sec: startSec, playing: true, before };
      }
      void send(remote, { t: 'load', tracks: sent, index, positionMs: Math.round(startSec * 1000), playing: true, repeat: usePlayer.getState().repeat });
      return true;
    },
    togglePlay() {
      const playing = !!phone()?.state?.playing;
      control(playing ? 'pause' : 'play');
      // Shown at once; the phone's next report confirms it.
      usePlayer.setState({ status: playing ? 'paused' : 'playing' });
    },
    next: () => control('next'),
    previous: () => control('previous'),
    seek: (seconds) => control('seek', { positionMs: Math.round(seconds * 1000) }),
    jumpTo(index) {
      const track = usePlayer.getState().queue[index]?.track;
      if (track) control('jump', { id: track.videoId, index });
    },
    setVolume(volume) {
      mutedAt = null; // GRIFFIN
      usePlayer.setState({ volume, muted: false });
      control('volume', { volume });
    },
    // GRIFFIN: upstream BitChord-PC 561897b0
    toggleMute() {
      const { volume, muted } = usePlayer.getState();
      if (muted || volume === 0) {
        const level = phoneLevel ?? UNKNOWN_LEVEL;
        mutedAt = null;
        usePlayer.setState({ volume: level, muted: false });
        control('volume', { volume: level });
      } else {
        // Before the phone has said its level, the one shown is only a stand-in.
        if (phone()?.state?.volume !== undefined) phoneLevel = volume;
        mutedAt = Date.now();
        usePlayer.setState({ muted: true });
        control('volume', { volume: 0 });
      }
    },
    cycleRepeat() {
      const repeat = ({ off: 'all', all: 'one', one: 'off' } as const)[usePlayer.getState().repeat];
      usePlayer.setState({ repeat });
      control('repeat', { repeat });
    },
    shuffleForPhone(on) {
      if (!servingFor || !deviceOf(servingFor)?.connected) return false;
      void send(servingFor, { t: 'control', action: 'shuffle', shuffle: on });
      return true;
    },
    toggleShuffle() {
      const shuffle = !usePlayer.getState().shuffle;
      usePlayer.setState({ shuffle });
      control('shuffle', { shuffle });
    },
    playhead() {
      const device = phone();
      if (!device?.state) return null;
      return { sec: positionMsOf(device) / 1000, paused: !device.state.playing || !!device.state.buffering };
    },
  });
  trackLog.d('connect: started');
  return () => {
    off();
    offLike();
    phones.clear(); // GRIFFIN
    setPeerLyrics(null);
    clearInterval(timer);
    unsubscribe();
    setRemoteHooks(null);
  };
}

export const setConnect = (change: { enabled?: boolean; name?: string | null; form?: 'laptop' | 'desktop' }) =>
  desktop?.connect?.set(change).then((snapshot) => snapshot && useConnect.setState({ snapshot }));
export const pairWith = (id: string) => desktop?.connect?.pair(id);
export const cancelPairing = () => desktop?.connect?.cancelPairing();
export const forgetDevice = (id: string) => desktop?.connect?.forget(id);
export const rescan = () => desktop?.connect?.rescan();
