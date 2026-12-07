package com.music.bitchord.data.settings

import com.music.bitchord.data.webdav.update
import com.music.bitchord.ui.components.VideoThumbnails
import android.content.Context
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.media3.common.Player
import com.music.bitchord.BuildConfig
import com.music.bitchord.auth.AuthStore
import com.music.bitchord.data.scrobbling.ScrobbleRetry
import com.music.bitchord.data.canvas.SpotifyToken
import com.music.bitchord.data.innertube.StreamResolver
import com.music.bitchord.data.lyrics.LyricsSource
import com.music.bitchord.data.sources.SourceKind
import com.music.bitchord.playback.AutoMixVisualFeed
import com.music.bitchord.playback.EqLayout
import com.music.bitchord.playback.EqualizerPreset
import com.music.bitchord.ui.player.AutoMixArtworkPreferences
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow


/**
 * Whether a stream started under this ceiling may be served by [kind].
 *
 * Asked per stream rather than written into
 * [SourceConfig.enabled][com.music.bitchord.data.sources.SourceConfig.enabled],
 * which is what this used to do — an `applyQualityPreset` call flipped the
 * module switches the moment a rung was picked. Two things
 * were wrong with that and both were reported together: picking a rung for
 * *mobile data* turned the sources off while sitting on Wi-Fi, and nothing
 * turned them back on when the connection changed, so a Wi-Fi ceiling of
 * Lossless still had no lossless source to reach. A ceiling is a property
 * of the connection in force; the switches on the Sources screen are the
 * user's standing choice. Storing the first in the second lost the second.
 *
 * [SourceKind.YOUTUBE] is permitted on every rung: it is what [maxKbps]
 * caps, and it is the only source that can answer at all when the ones
 * above it are skipped.
 */
fun AudioQuality.permits(kind: SourceKind): Boolean = when (this) {
    AudioQuality.LOSSLESS -> true
    // No lossless answer is wanted here, and a source that can serve one is
    // the slow half of the list: an addon fronting several catalogues walks
    // all of them before it answers, which is seconds spent to land on a
    // lossy transcode.
    AudioQuality.HIGH -> !kind.canServeLossless
    AudioQuality.MEDIUM, AudioQuality.LOW -> kind == SourceKind.YOUTUBE
}

/**
 * PCM format requested from Media3's AudioTrack sink.
 *
 * FLOAT_32 is not a cosmetic "hi-res" switch: it makes Media3 convert
 * high-resolution integer PCM to IEEE-754 float and configure AudioTrack for
 * PCM_FLOAT. Android may still route/resample it according to the selected
 * output device, which is why the player exposes the negotiated format.
 */
enum class OutputPcmMode(val label: String) {
    PCM_16("16-bit PCM"),
    FLOAT_32("32-bit float"),
}

/**
 * Which exclusive output, if any, a track is sent to unchanged. Declared in
 * the order the settings picker lists them; persisted by name, so the order
 * can change freely.
 *
 * Bit-perfect output bypasses the equalizer, loudness normalization,
 * crossfade, Automix, playback speed and software volume: any of them would
 * change the samples. Volume belongs to the DAC.
 *
 * See [com.music.bitchord.playback.audio.bitperfect.BitPerfectOutput].
 */
enum class BitPerfectMode {
    OFF,

    /**
     * BitChord's own USB Audio Class driver on libusb: any Android version,
     * volume set on the DAC itself. Requires USB permission.
     */
    USB_DIRECT,

    /** An AAudio exclusive stream to a built-in DAC, for digital audio players. */
    DAP_EXCLUSIVE,

    /** Android 14's bit-perfect mixer for a USB DAC. */
    USB_ANDROID,
}

/**
 * What to keep when a track is saved to the device.
 *
 * Deliberately not [AudioQuality]. That enum budgets a *stream*, and is priced
 * per hour because the same bytes are spent again on every replay. A download is
 * the opposite trade — paid for once, kept, played from disk forever after — so
 * the figure that decides it is what one track costs, and the rung worth
 * defaulting to is the top one rather than the cheap one.
 *
 * The rungs themselves differ too. On the YouTube fallback path a download is
 * Opus-in-WebM (see
 * [StreamResolver.resolveForDownload][com.music.bitchord.data.innertube.StreamResolver.resolveForDownload]),
 * while configured sources can supply their own AAC or lossless copy. And
 * [LOSSLESS] has no streaming counterpart at all: it is the only rung that lets
 * a configured source's bit-exact file end up as a file on disk.
 */
enum class DownloadQuality(
    /** Ceiling for the YouTube Opus ladder. [Int.MAX_VALUE] means "whichever rung is best". */
    val maxKbps: Int,
    val label: String,
    val detail: String,
    /** Roughly what one four-minute track costs at this rung, sans unit context. */
    val perTrack: String,
    /** Whether a source's bit-exact file is worth keeping, or a transcode will do. */
    val keepsLossless: Boolean,
) {
    STANDARD(128, "Standard", "~128 kbps Opus · fits more on the device", "~4 MB", false),
    HIGH(Int.MAX_VALUE, "High", "Best audio on offer; source quality first", "~8 MB", false),
    LOSSLESS(
        Int.MAX_VALUE,
        "Lossless",
        "Bit-exact if a source has it, best Opus if not",
        "~35 MB",
        true,
    ),
}

enum class ThemeMode(val label: String) {
    SYSTEM("System"), LIGHT("Light"), DARK("Dark")
}

/**
 * How the app's SF Pro Display is set. [DEFAULT] draws each weight one cut
 * lighter and spaces it to Apple Music's own screens; [LEGACY] is the cut the
 * app shipped with before that, every weight its own and spaced tight.
 */
enum class AppFont {
    DEFAULT,
    LEGACY,

    /** KO: the phone's own font, so Korean and Latin share one typeface. */
    SYSTEM,
}

/**
 * Which of the equaliser's two tabs is driving the sound.
 *
 * One at a time rather than both at once: they are two ways of describing the
 * same curve, and summing them would mean a tone pad sitting at dead centre
 * still quietly altering whatever the sliders said.
 */
enum class EqualizerMode {
    /** The tone pad: tilt, contour, and how wide each is. */
    DYNAMIC,

    /** Seven sliders and a preset list. */
    MANUAL,
}

/** Stable persisted ordering for each on-device music library. */
enum class LocalMusicSort {
    TITLE_ASC,
    TITLE_DESC,
    DATE_ADDED,
    DATE_MODIFIED,
}

/**
 * Ordering for the track list on an album or playlist page — the same idea as
 * the Downloads folder's sort, with a date option for the one thing a
 * catalogue row can still be dated by: the position it sits at. A playlist's
 * running order is the order songs were added in — YouTube Music appends each
 * addition at the foot — so read backwards it *is* a date order, newest first.
 * DetailScreen.kt holds the sort itself. Persisted app-wide rather than per
 * page: one choice, kept until the user makes another.
 */
enum class SongSort {
    DEFAULT,

    /**
     * By the file's own track-number tag — only offered on a page whose rows
     * carry one, which in practice means an album off the device's files.
     */
    TRACK_NUMBER,
    TITLE_ASC,
    TITLE_DESC,
    DATE_ADDED_ASC,
    DATE_ADDED_DESC,
}

/**
 * App settings, backed by SharedPreferences and exposed as flows.
 *
 * PlaybackService runs in the same process as the UI, so it observes these
 * same flows and applies changes to the live ExoPlayer instance immediately —
 * no restart, no rebinding.
 */
object AppSettings {

    private lateinit var prefs: SharedPreferences

    /**
     * Credentials — API keys and tokens, the [SECRETS] — in an encrypted store
     * of their own, kept out of the system's backups (see backup_rules.xml):
     * the settings file is backed up to the cloud and copied in a device
     * transfer as it is, in clear text.
     */
    private lateinit var secrets: SharedPreferences

    /** Only for the Discord, WebDAV and SMB secrets — everything else on here is plain prefs. */
    private lateinit var authStore: AuthStore

    /**
     * Quality ceilings, one per kind of connection — the point of the split is
     * that Wi-Fi can stay on Lossless while mobile data is capped. Both
     * default to Lossless; the mobile plan is the user's to budget, not ours
     * to assume.
     */
    val audioQualityWifi = MutableStateFlow(AudioQuality.LOSSLESS)
    val audioQualityCellular = MutableStateFlow(AudioQuality.LOSSLESS)

    /** Allowed duration difference when replacing a playing stream with one from a source. */
    val upgradeLengthSlackSeconds = MutableStateFlow(DEFAULT_UPGRADE_LENGTH_SLACK_SECONDS)

    /**
     * What a saved file should be, answered on its own terms.
     *
     * Kept apart from the two ceilings above on purpose. Those are about what
     * this minute's connection costs, and a download outlives the minute it was
     * started in — capping a permanent file at whichever network happened to be
     * in hand bakes a temporary decision into a lasting artefact, and the
     * reverse (a High ceiling on Wi-Fi implying 35MB FLACs of everything) is
     * just as wrong in the other direction.
     *
     * Data spend on a download is [wifiOnlyDownloads]' problem, not this
     * setting's, which is what lets this one be purely about the file.
     *
     * Defaults to [DownloadQuality.LOSSLESS] because that is what the download
     * path already did on an uncapped connection, and [migrateDownloadQuality]
     * keeps it that way for the people it didn't.
     */
    val downloadQuality = MutableStateFlow(DownloadQuality.LOSSLESS)

    /**
     * Refuse to start a download while the connection charges for data.
     *
     * Metered rather than literally-Wi-Fi, the same test [effectiveAudioQuality]
     * makes, because the thing worth protecting is the bill and not the radio: a
     * tethered hotspot is Wi-Fi that costs money, and an unmetered home
     * connection is worth using whether or not it arrives over Wi-Fi.
     *
     * On by default, and that is a deliberate change of behaviour for anyone
     * updating. [downloadQuality] defaulting to Lossless means a tap that used
     * to spend four megabytes of mobile data can now spend thirty-five, and of
     * the two ways to get that wrong — silently overspending a data plan, or
     * refusing with a sentence naming the switch that would allow it — only the
     * second is recoverable by the person it happens to.
     */
    val wifiOnlyDownloads = MutableStateFlow(true)

    /**
     * Keep ordinary downloads in Music/BitChord where other music apps can see
     * them. Off (the default) keeps downloads in this app's private storage.
     * HLS downloads always stay private because they are a playlist package,
     * not one portable audio file.
     */
    val exportDownloads = MutableStateFlow(false)

    /**
     * Check the playlists downloaded whole for newly added songs and download
     * them, in the background. Off by default: it spends data and storage
     * without being asked each time. See [com.music.bitchord.download.PlaylistSync].
     */
    val syncDownloadedPlaylists = MutableStateFlow(false)

    /**
     * Keep every liked song downloaded: the account's Liked Music is fetched
     * whole once, then each new like follows it. Off by default for the same
     * reason as [syncDownloadedPlaylists], which does the work for it — see
     * [com.music.bitchord.download.PlaylistSync].
     */
    val downloadLikedSongs = MutableStateFlow(false)

    /** Whether the active network charges for data. `null` while offline. */
    val meteredConnection = MutableStateFlow<Boolean?>(null)

    // `losslessAudio` used to live here, behind a "Prefer lossless" switch on
    // the Sources screen. It is gone: sources are asked for their best and each
    // degrades on its own terms, so the switch's only real effect was to ask a
    // module for a worse file than it was holding. See
    // [SourceResolver.requestForNow][com.music.bitchord.data.sources.SourceResolver.requestForNow],
    // which now reads [effectiveAudioQuality] and nothing else.

    val crossfadeSeconds = MutableStateFlow(0)

    /**
     * Lets Automix's analyzer decide the transition's timing and length
     * from each track's tempo, energy and structure, replacing the fixed
     * [crossfadeSeconds] window rather than needing it set to anything first
     * — [crossfadeSeconds] only matters here as a fallback while a pair is
     * still being analysed. Off by default: analysis costs a background
     * decode per track.
     *
     * See [com.music.bitchord.playback.smart.TransitionPlanner].
     */
    val smartFadeEnabled = MutableStateFlow(false)
    private val _autoMixArtwork = MutableStateFlow(AutoMixArtworkPreferences())
    val autoMixArtwork = _autoMixArtwork.asStateFlow()
    val sleepTimerFadeOut = MutableStateFlow(true)

    /** The CPU budget used by Beat This! and vocal analysis for Automix. */
    val automixPerformanceMode = MutableStateFlow(AutomixPerformanceMode.BALANCED)
    val skipSilence = MutableStateFlow(false)

    /** Requested PCM representation at the Android AudioTrack boundary. */
    val outputPcmMode = MutableStateFlow(OutputPcmMode.PCM_16)

    /** Prefer an attached USB audio output over the system's normal route. */
    val preferUsbDac = MutableStateFlow(false)

    /** Unprocessed output to a DAC; see [BitPerfectMode]. */
    val bitPerfectMode = MutableStateFlow(BitPerfectMode.OFF)

    /**
     * Lets direct USB play to a DAC with no volume control BitChord can set:
     * full scale, with the DAC's own knob (if any) the only volume. Off unless
     * the listener accepts a second warning.
     */
    val usbAllowFixedVolume = MutableStateFlow(false)

    /**
     * Lets the exclusive output convert a track its DAC can't take as it is, to
     * the DAC's highest format. Off, such a track goes to normal output and no
     * sample on the exclusive path is ever changed.
     */
    val convertForLimitedDac = MutableStateFlow(false)

    /**
     * Level every track to the same loudness, using YouTube's own
     * normalization figure for it — see
     * [com.music.bitchord.playback.PlaybackService.setupLoudnessEnhancer].
     *
     * On by default, which is the one genuinely contentious thing about it.
     * The case for it: a queue drawn from several sources is a queue of
     * several mastering eras, and the gap between a 1980s CD transfer and a
     * modern master is routinely fifteen decibels — loud enough that the
     * listener's own volume control is the wrong tool, because the setting
     * that suits one track hurts at the next. Every streaming service
     * normalizes by default for the same reason.
     *
     * The case against it is that a constant gain is still a multiplication,
     * so this is the first thing in BitChord that is *on* out of the box and
     * alters samples. Rather than hide that, the Audio Pipeline readout names
     * it: its Bit-exact row reports the first stage in the chain that is
     * altering samples, and switching this off is the first thing a listener
     * chasing an untouched signal would do.
     */
    val loudnessNormalization = MutableStateFlow(true)

    /** Skip loudness normalization while the active output is the phone's own speaker. */
    val loudnessOffOnSpeaker = MutableStateFlow(true)

    /**
     * Whether a source offering a Dolby Atmos rendition is allowed to serve it.
     *
     * On by default: where the device can decode it, Atmos is the premium
     * rendition the catalogue holds and the one most people are paying a
     * subscription for.
     *
     * Off is a real preference and not just a safety valve. Atmos is E-AC-3,
     * which is *lossy* — a track with an Atmos master is frequently also held
     * as a FLAC, and someone listening on wired headphones may well prefer the
     * bit-exact stereo copy to a spatial mix their output can't render. Turning
     * this off is how they say so; see
     * [ModuleSource.unplayable][com.music.bitchord.data.sources.ModuleSource],
     * which is where the refusal is applied.
     *
     * Independent of whether the device *can* decode it — that question is
     * [DeviceCodecs.playsDolbyAtmos][com.music.bitchord.data.sources.DeviceCodecs],
     * and the two are deliberately not folded together: this one is the
     * listener's answer, is persisted, and must survive being read on a phone
     * that cannot honour it (a restored backup, a swapped device) without
     * quietly rewriting itself.
     */
    val dolbyAtmos = MutableStateFlow(true)

    /**
     * Play a YouTube-queued track straight from an addon ranked above YouTube,
     * rather than starting it on YouTube and swapping up mid-song.
     *
     * Also narrows read-ahead to the next track only, and only once the
     * playing one is within [DirectSourceGate.WINDOW_MS][com.music.bitchord.playback.DirectSourceGate.WINDOW_MS]
     * of its transition — see [DirectSourceGate][com.music.bitchord.playback.DirectSourceGate].
     * Automix analysis is untouched: it keeps reading its own YouTube Opus copy.
     */
    val directSourceStream = MutableStateFlow(false)

    /**
     * The listener's word that their YouTube account has Premium, and that
     * YouTube playback should take the signed-in route that reaches Premium's
     * ~256kbps Opus (itag 774) instead of the anonymous 251 — the route
     * age-restricted tracks already take. See
     * [InnerTubeXResolver.extract][com.music.bitchord.data.innertube.InnerTubeXResolver.extract].
     *
     * Off by default and asked rather than detected: nothing InnerTubeX
     * exposes confirms the entitlement, and claiming it for an account
     * without Premium only costs that account the faster anonymous route.
     */
    val youtubePremiumAudio = MutableStateFlow(false)

    /**
     * Widens stereo output via [com.music.bitchord.playback.SpatialAudioProcessor],
     * a stereo widening + cross-feed effect running inside ExoPlayer's own
     * pipeline. Not true object-based spatial audio — YouTube only ever hands
     * us a stereo stream, so there's no Atmos-style source to render.
     */
    val spatialAudio = MutableStateFlow(false)

    /**
     * The app's own equaliser, master switch.
     *
     * Separate from the system equaliser row beside it, which is still there and
     * still opens the device's panel. The two stack rather than compete — this
     * one runs inside ExoPlayer before the sink, that one hangs off the audio
     * session after it — so someone who prefers their OEM's can leave this off
     * and lose nothing.
     */
    val equalizerEnabled = MutableStateFlow(false)

    /** Which tab is driving it. */
    val equalizerMode = MutableStateFlow(EqualizerMode.DYNAMIC)

    /** Tone pad, horizontal: warm at -5, bright at +5. */
    val equalizerToneX = MutableStateFlow(0)

    /** Tone pad, vertical: scooped at -5, mid-forward at +5. */
    val equalizerToneY = MutableStateFlow(0)

    /** Tone pad bandwidth: Broad when false, Focused when true. */
    val equalizerFocused = MutableStateFlow(false)

    /** Left/right trim, -1 hard left to +1 hard right. Applies to both tabs. */
    val equalizerBalance = MutableStateFlow(0f)

    /** The manual tab's seven gains, in decibels, low to high. */
    val equalizerBands = MutableStateFlow(EqualizerPreset.FLAT.bands)

    /**
     * Which preset the bands currently are, or [EqualizerPreset.CUSTOM].
     *
     * Derived from [equalizerBands] rather than independent of it — see
     * [setEqualizerBands] — so a slider dragged back to where a preset left it
     * makes the row say that preset's name again instead of "Custom" forever.
     */
    val equalizerPreset = MutableStateFlow(EqualizerPreset.FLAT)

    val playbackSpeed = MutableStateFlow(1.0f)
    val themeMode = MutableStateFlow(ThemeMode.DARK)
    val appFont = MutableStateFlow(AppFont.DEFAULT)

    /** Keep playing similar music once the queue runs out. */
    val autoplay = MutableStateFlow(true)

    /** Whether the queue is held in shuffled order (Mix button). */
    val shuffleEnabled = MutableStateFlow(false)

    /** Repeat mode for the player — Off, All, or One. */
    val repeatMode = MutableStateFlow(Player.REPEAT_MODE_OFF)

    /** Put the playing track's codec, bitrate and sample rate on the player. */
    val showNerdStats = MutableStateFlow(false)

    /**
     * The "Best Part" button on the player's artwork, which skips to the part of
     * the song listeners replay most. On unless turned off.
     */
    val showBestPart = MutableStateFlow(true)

    /** Show the output / Listen Together pill under the player's transport. */
    val showListenTogetherButton = MutableStateFlow(false)

    /** Freezes the main player's mesh gradient instead of letting it drift/crossfade. */
    val reduceAnimation = MutableStateFlow(false)

    /**
     * Whether the welcome pages (party name, then YouTube sign-in) have been
     * through. Absent rather than true for anyone updating from a build that
     * had no onboarding, so they get it once too — they have no party name yet.
     */
    val onboardingComplete = MutableStateFlow(false)

    /** Requests a sustained high-refresh UI. Off keeps Android's automatic policy. */
    val highPerformanceMode = MutableStateFlow(false)

    /** Preferred UI refresh rate while [highPerformanceMode] is enabled. */
    val performanceRefreshRate = MutableStateFlow(DEFAULT_PERFORMANCE_REFRESH_RATE)

    /** Stop playback when the app is swiped away from the recent apps screen. */
    // KO: off by default — swiping Griffin away from recents keeps the music playing,
    // as people expect of a music app (upstream turned this on in 1.9). The switch stays.
    val stopOnTaskRemoved = MutableStateFlow(false)

    /**
     * KO: "앱 내 볼륨" — the player's volume bar sets the app's own level instead of
     * the phone's media volume, which it leaves alone. See [appGain].
     */
    val independentVolume = MutableStateFlow(false)

    /** KO: the app's own level, 0..1, while [independentVolume] is on. */
    val appVolume = MutableStateFlow(1f)

    /** KO: the gain the player applies on top of everything else: [appVolume] while [independentVolume] is on, else none. */
    // Squared: the bar reads like a volume control (half way is about -12 dB), not a linear
    // amplitude that barely changes over its upper half.
    // Off whenever bit-perfect output is set up: that path takes the samples as they are, so the
    // volume bar goes back to the media volume there (see InAppVolume) and nothing is left scaled.
    fun appGain(): Float =
        if (independentVolume.value && bitPerfectMode.value == BitPerfectMode.OFF) appVolume.value.let { it * it } else 1f

    /** Hides the volume slider on the main player, leaving the rest of the layout to reflow. */
    val hideVolumeBar = MutableStateFlow(false)

    /** Hides the device status bar (clock, battery, notifications) while the main player is open. */
    val hideStatusBarInPlayer = MutableStateFlow(false)

    /** Hides the "Playing from" / "Played by" caption at the top of the main player. */
    val hideSongStatus = MutableStateFlow(false)

    /** Hides the lyrics preview strip on the main and mini player screens. */
    val hideLyricsPreview = MutableStateFlow(false)

    /** Draws the BitChord mark at the top of a shared lyrics card. */
    val lyricsCardLogo = MutableStateFlow(true)

    val showQueueHistory = MutableStateFlow(false)

    /** Swiping a song row plays it next instead of adding it to the end of the queue. */
    val swipeToPlayNext = MutableStateFlow(false)

    /** Once a song has been suggested or played this session, AutoPlay won't offer it again. */
    val dontRepeatSuggestions = MutableStateFlow(false)

    /** Music videos play as their audio version — see [com.music.bitchord.playback.MusicOnlyPlayback]. */
    val preferMusicOnly = MutableStateFlow(false)

    /** Home's Recents shelf. */
    val hideRecents = MutableStateFlow(false)

    /** Music videos come off the Home feed, along with any shelf left with nothing else on it. */
    val hideHomeVideos = MutableStateFlow(false)

    /** Home's Top Picks for You shelf. */
    val hideTopPicks = MutableStateFlow(false)

    /** Home's Find Your Mood shelf. Explore's moods are a page the listener opened, so they stay. */
    val hideHomeMoods = MutableStateFlow(false)

    /** Music videos are square wherever they show — see [com.music.bitchord.ui.components.VideoThumbnails]. */
    val squareVideoThumbnails = MutableStateFlow(false)

    /** Analyzes audio waveform/envelope to align matching playback moment between versions. */
    val smartVersionAlignment = MutableStateFlow(true)

    /** Drops haze blur (status bar, mini player, bottom fade, lyrics focus) for a solid-fill look. */
    val reduceDynamicBlur = MutableStateFlow(false)

    /**
     * Draws the player's glyphs and text, and the dark menus' rows, in plain white
     * over what is behind them instead of blending the artwork's colour into them.
     */
    val disableBlendEffects = MutableStateFlow(false)

    /** Real backdrop-sampled glass (blur, lens refraction) on the floating nav bar, Android 12+ only. */
    val liquidGlass = MutableStateFlow(false)

    /**
     * Frosts the glass instead of refracting it, for phones the lens shader is too
     * much for: the bar's rim, shadow, tint and motion all stay. A Liquid Glass
     * option, honoured only while [liquidGlass] is on.
     */
    val glassPerformance = MutableStateFlow(false)

    /**
     * Blurs what scrolls under the status bar and the top controls, easing out
     * just below them, instead of fading it to the page colour. A Liquid Glass
     * option, honoured only while [liquidGlass] is on. Off by default: it costs
     * frames. Reduce dynamic blur overrides it.
     */
    val progressiveBlur = MutableStateFlow(false)

    /** Blurs unfocused lyric lines, keeping the active line sharp. */
    val lyricsBlur = MutableStateFlow(true)

    /** Positive values delay synced lyrics; negative values bring them forward. */
    val lyricsOffsetMs = MutableStateFlow(0)

    /**
     * Which language the lyrics translate button translates *into*.
     *
     * Blank — the default — means "whatever the app is set to", and is stored
     * as blank rather than resolved once: someone who has never touched this
     * has expressed no preference, and switching the app to Spanish should
     * carry their lyrics with it rather than leaving them on the English they
     * happened to be reading the day the setting was written.
     */
    val translationLanguage = MutableStateFlow("")

    /** Translate lyrics with Claude instead of Google Translate. See [LyricsTranslation.claudeEnabled]. */
    val claudeTranslation = MutableStateFlow(false)

    /**
     * KO: with the translation left on, a song with nothing stored is translated by Claude
     * on its own, as a tap would — songs already in the target language skipped. Off by
     * default: each one is a paid request.
     */
    val autoClaudeTranslation = MutableStateFlow(false)

    /**
     * KO: the first-use guide — 0 not yet decided, 1 still to be shown (a new install, shown
     * once onboarding is done), 2 shown or not needed. See WelcomeGuide.
     */
    val welcomeGuideState = MutableStateFlow(0)

    /** The user's own Claude API key from the Anthropic Console. Stays on this device. */
    val claudeApiKey = MutableStateFlow("")

    /** Which Claude model answers — see [LyricsTranslation.claudeModel]. */
    val claudeModel = MutableStateFlow(com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_HAIKU)

    /** Korean speech level for Claude's translations — see [LyricsTranslation.translationSpeech]. */
    val claudeSpeech = MutableStateFlow(com.music.bitchord.data.lyrics.LyricsTranslation.SPEECH_AUTO)

    /** Idiomatic or literal — see [LyricsTranslation.translationMode]. */
    val claudeMode = MutableStateFlow(com.music.bitchord.data.lyrics.LyricsTranslation.MODE_NATURAL)

    /** Dollars a month Claude may spend before Google takes over; 0 for no limit. */
    val claudeMonthlyCap = MutableStateFlow(0.0)

    /** How amounts are shown: [MONEY_USD], [MONEY_KRW] or [MONEY_BOTH]. */
    val moneyDisplay = MutableStateFlow(MONEY_BOTH)

    /** Won to the dollar, as the user set it, for showing amounts in won. */
    val krwPerUsd = MutableStateFlow(DEFAULT_KRW_PER_USD)

    /** Where the rate comes from: [RATE_AUTO], fetched once a day, or [RATE_MANUAL], [krwPerUsd]. */
    val krwRateMode = MutableStateFlow(RATE_AUTO)

    /** Which service an automatic rate is fetched from: [RATE_SOURCE_ECB] or [RATE_SOURCE_EXIM]. */
    val krwRateSource = MutableStateFlow(RATE_SOURCE_ECB)

    /** The Korea Eximbank Open API key, for [RATE_SOURCE_EXIM]. A secret: never exported. */
    val eximApiKey = MutableStateFlow("")

    /** The card's overseas fee, in percent, added on top of the rate. */
    val cardFeePercent = MutableStateFlow(0.0)

    /** The last rate fetched, and what it was: 0 when none has been. */
    val fetchedRate = MutableStateFlow(FetchedRate())

    data class FetchedRate(
        val krw: Double = 0.0,
        /** "2026-11-19": the day the rate is for. */
        val date: String = "",
        /** [RATE_SOURCE_ECB], [RATE_SOURCE_EXIM] or [RATE_SOURCE_OPEN_ER]. */
        val source: String = "",
        /** When it was fetched, epoch millis. */
        val at: Long = 0L,
    )

    /** The rate amounts are shown at: the fetched or the typed one, with the card's fee on top. */
    val krwRate = MutableStateFlow(DEFAULT_KRW_PER_USD.toDouble())

    /** The rate before the fee: what [krwRate] is built from. */
    fun baseKrwRate(): Double {
        val fetched = fetchedRate.value.krw
        return if (krwRateMode.value == RATE_AUTO && fetched > 0.0) fetched else krwPerUsd.value.toDouble()
    }

    private fun recomputeKrwRate() {
        krwRate.value = baseKrwRate() * (1.0 + cardFeePercent.value / 100.0)
    }

    const val RATE_AUTO = "auto"
    const val RATE_MANUAL = "manual"
    const val RATE_SOURCE_ECB = "ecb"
    const val RATE_SOURCE_EXIM = "exim"
    const val RATE_SOURCE_OPEN_ER = "open_er"

    /** The share of the monthly limit, in percent, at which a notification says so; 0 for none. */
    val claudeCapWarnPercent = MutableStateFlow(80)

    /**
     * Dollars a day Claude's answers as they are asked for may cost before
     * Google takes over until midnight; 0 for no limit. Batches are not
     * counted: they are sent on purpose, after their cost was shown.
     */
    val claudeDailyCap = MutableStateFlow(0.0)

    /** Today's spending on answers asked for as they are needed — what [claudeDailyCap] is set against. */
    val claudeToday = MutableStateFlow(DayUsage())

    data class DayUsage(val day: String = currentDay(), val usd: Double = 0.0)

    /** Songs in each batch a translate-ahead job sends, and downloads gather before one is sent. */
    val translateAheadChunk = MutableStateFlow(20)

    const val MONEY_USD = "usd"
    const val MONEY_KRW = "krw"
    const val MONEY_BOTH = "both"
    const val DEFAULT_KRW_PER_USD = 1400
    const val MIN_KRW_PER_USD = 100
    const val MAX_KRW_PER_USD = 5000

    /** Ask Sonnet once when Haiku declines a song. See [LyricsTranslation.sonnetStandInEnabled]. */
    val claudeSonnetStandIn = MutableStateFlow(true)

    /** The romanize button shows Claude's reading in the reader's own script. See [LyricsTranslation.claudeReading]. */
    val claudeReading = MutableStateFlow(true)

    /**
     * What the romanize button shows: [PRONOUNCE_FREE], Google's romanisation
     * written in Hangul on the phone; [PRONOUNCE_CLAUDE], Claude's reading;
     * or [PRONOUNCE_ROMAJI], Google's romanisation as it is. A long press on
     * the button asks Claude for one song whatever is chosen.
     */
    val pronunciationMode = MutableStateFlow(PRONOUNCE_FREE)

    const val PRONOUNCE_FREE = "free"
    const val PRONOUNCE_CLAUDE = "claude"
    const val PRONOUNCE_ROMAJI = "romaji"

    /** The listener's own instructions for Claude's translations. See [LyricsTranslation.listenerInstructions]. */
    val claudeInstructions = MutableStateFlow("")

    /** The instructions go with the song explanations too. */
    val claudeInstructionsForMeaning = MutableStateFlow(false)

    /** Look up each song's background on the web, once, for its translation and explanation. Off unless chosen: it costs a search. */
    val songBackground = MutableStateFlow(false)

    /** Beta builds are offered as updates too, not only the stable releases; see AppUpdateChecker. */
    val betaUpdates = MutableStateFlow(false)

    /** Radio and AutoPlay songs that repeat a queued recording are taken out as they arrive, by Claude. */
    val queueTidyAuto = MutableStateFlow(false)

    /** KO: Spotify tracks the rules cannot place are chosen by Claude; see SpotifyClaudeMatch. */
    val spotifyClaudeMatch = MutableStateFlow(true)

    /** KO: the version whose what's-new window was last shown (or skipped, on a fresh install). */
    val whatsNewSeen = MutableStateFlow("")

    /** KO: the what's-new window is never shown after an update. */
    val whatsNewNever = MutableStateFlow(false)

    /** KO: the lyrics buttons whose first-use hint this device has shown; see LyricsHints. */
    val lyricsHintsSeen = MutableStateFlow<Set<String>>(emptySet())

    /** Furigana written in Hangul rather than hiragana; see LyricsTranslation.claudeFurigana. */
    val furiganaHangul = MutableStateFlow(false)

    /** Radio and AutoPlay hold back songs heard through in this many days (0 = off); see RecentRadio. */
    val radioFreshDays = MutableStateFlow(0)

    /** Heard songs left out of a station rather than only moved behind the unheard ones. */
    val radioFreshDrop = MutableStateFlow(false)

    /** Over Bluetooth, the playing lyric line takes the title's place; see BluetoothLyrics. */
    val bluetoothLyrics = MutableStateFlow(false)

    /** Bluetooth lyrics on earbuds and headphones too, not only a car or a speaker. */
    val bluetoothLyricsEarphones = MutableStateFlow(false)

    /** What the Bluetooth title shows: one of the BLUETOOTH_LYRICS_* values. */
    val bluetoothLyricsShow = MutableStateFlow(BLUETOOTH_LYRICS_TRANSLATION_OR_ORIGINAL)

    /** The song background looked up by Sonnet rather than Haiku. */
    val songBackgroundSonnet = MutableStateFlow(false)

    /** When the wikis have nothing on a song, search the whole web once more. */
    val songBackgroundWiden = MutableStateFlow(true)

    /** The usage tallies' name for web searches: counted one "token" per search, priced per search. */
    const val WEB_SEARCH_MODEL = "web_search"

    const val MAX_INSTRUCTIONS_CHARS = 500

    /** A small bar of the current lyric line over other apps while playing. See FloatingLyrics. */
    val floatingLyrics = MutableStateFlow(false)

    /** The floating bar lets touches through and cannot be moved. */
    val floatingLyricsLocked = MutableStateFlow(false)

    /** The floating bar's text size: [FLOATING_SMALL], [FLOATING_MEDIUM] or [FLOATING_LARGE]. */
    val floatingLyricsSize = MutableStateFlow(FLOATING_MEDIUM)

    /** How solid the floating bar's background is, in percent. */
    val floatingLyricsOpacity = MutableStateFlow(85)

    /** What the floating bar shows: [FLOATING_BOTH], [FLOATING_ORIGINAL] or [FLOATING_TRANSLATION]. */
    val floatingLyricsShow = MutableStateFlow(FLOATING_BOTH)

    /** The floating bar cannot be dragged; tapping and holding it work as before. Unlike [floatingLyricsLocked], touches still land on it. */
    val floatingLyricsPinned = MutableStateFlow(false)

    /** The floating bar shows the next line too, smaller, under the one being sung. */
    val floatingLyricsNextLine = MutableStateFlow(false)

    /** What is drawn around the floating bar's letters: [FLOATING_EDGE_NONE], [FLOATING_EDGE_SHADOW] or [FLOATING_EDGE_OUTLINE]. */
    val floatingLyricsEdge = MutableStateFlow(FLOATING_EDGE_NONE)

    /** The floating bar's translation colour, one of [FLOATING_COLORS]' keys. */
    val floatingLyricsTranslationColor = MutableStateFlow(FLOATING_COLOR_WHITE)

    /** Moves the floating bar's lyrics on top of the player's own offset, in milliseconds; positive shows them later. */
    val floatingLyricsOffsetMs = MutableStateFlow(0)

    const val FLOATING_EDGE_NONE = "none"
    const val FLOATING_EDGE_SHADOW = "shadow"
    const val FLOATING_EDGE_OUTLINE = "outline"
    const val FLOATING_COLOR_WHITE = "white"
    const val FLOATING_OFFSET_LIMIT_MS = 1_000

    /** The floating bar's translation colours, in the order offered, as ARGB. */
    val FLOATING_COLORS: Map<String, Int> = linkedMapOf(
        FLOATING_COLOR_WHITE to 0xE6FFFFFF.toInt(),
        "yellow" to 0xFFFFD60A.toInt(),
        "sky" to 0xFF64D2FF.toInt(),
        "green" to 0xFF7CE38B.toInt(),
        "pink" to 0xFFFF8FB1.toInt(),
        "orange" to 0xFFFFB04D.toInt(),
    )

    const val FLOATING_SMALL = "small"
    const val FLOATING_MEDIUM = "medium"
    const val FLOATING_LARGE = "large"
    const val FLOATING_BOTH = "both"
    const val FLOATING_ORIGINAL = "original"
    const val FLOATING_TRANSLATION = "translation"

    /** Whether "Translate lyrics ahead" explains itself and asks before sending; off, it sends with the last choices. */
    val translateAheadIntro = MutableStateFlow(true)

    /** The model last chosen for translating ahead. */
    val translateAheadModel = MutableStateFlow(com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_HAIKU)

    /** Whether the pronunciation was last asked for along with the translation. */
    val translateAheadReading = MutableStateFlow(false)

    /** KO: translating ahead asks for furigana too, for the Japanese songs among them. */
    val translateAheadFurigana = MutableStateFlow(false)

    /**
     * What Claude has been asked this month, in tokens per model, so Settings
     * can show roughly what it costs. Reset by hand; rolls over by itself when
     * the month changes (last month's figure is kept for comparison).
     */
    val claudeUsage = MutableStateFlow(ClaudeUsage())

    data class ClaudeUsage(
        /** "2026-11": the month the tallies belong to. */
        val month: String = currentMonth(),
        val inputByModel: Map<String, Long> = emptyMap(),
        val outputByModel: Map<String, Long> = emptyMap(),
        /** Last month's estimated cost, for the row to show beside this month's. */
        val previousMonthUsd: Double? = null,
    ) {
        /** Tokens sent at the full input price: not searches, and not what the prompt cache read or wrote. */
        val inputTokens: Long get() = inputByModel.filterKeys { model ->
            model.removeSuffix(com.music.bitchord.data.lyrics.LyricsTranslation.BATCH_MODEL_SUFFIX) != WEB_SEARCH_MODEL &&
                com.music.bitchord.data.lyrics.LyricsTranslation.baseModel(model) == model.removeSuffix(com.music.bitchord.data.lyrics.LyricsTranslation.BATCH_MODEL_SUFFIX)
        }.values.sum()
        val outputTokens: Long get() = outputByModel.values.sum()
        val isEmpty: Boolean get() = inputTokens == 0L && outputTokens == 0L

        /** The list price of this month's tokens, in dollars. */
        fun estimatedUsd(): Double = inputByModel.keys.union(outputByModel.keys).sumOf { model ->
            val (inPrice, outPrice) = claudePricePerMillion(model)
            (inputByModel[model] ?: 0L) * inPrice / 1_000_000.0 + (outputByModel[model] ?: 0L) * outPrice / 1_000_000.0
        }
    }

    /**
     * The months before this one, newest first, at most [USAGE_MONTHS_KEPT].
     * A month carried over from before this was kept has only its total.
     */
    val claudeUsageHistory = MutableStateFlow<List<MonthUsage>>(emptyList())

    const val USAGE_MONTHS_KEPT = 11

    data class MonthUsage(
        val month: String,
        val inputByModel: Map<String, Long> = emptyMap(),
        val outputByModel: Map<String, Long> = emptyMap(),
        /** A month known only by its total. */
        val usdOnly: Double? = null,
    ) {
        private fun cost(model: String): Double {
            val (inPrice, outPrice) = claudePricePerMillion(model)
            return (inputByModel[model] ?: 0L) * inPrice / 1_000_000.0 + (outputByModel[model] ?: 0L) * outPrice / 1_000_000.0
        }

        private val models: Set<String> get() = inputByModel.keys + outputByModel.keys

        fun usd(): Double = usdOnly ?: models.sumOf { cost(it) }

        /** What went through a batch, at half price. */
        fun batchUsd(): Double = models.filter { it.endsWith(com.music.bitchord.data.lyrics.LyricsTranslation.BATCH_MODEL_SUFFIX) }.sumOf { cost(it) }

        /** Sonnet's share of the month's cost, 0..1. */
        fun sonnetShare(): Double {
            val total = usd()
            if (total <= 0.0 || usdOnly != null) return 0.0
            return models.filter { com.music.bitchord.data.lyrics.LyricsTranslation.baseModel(it) == com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_SONNET }.sumOf { cost(it) } / total
        }
    }

    /** This month and the ones before it, newest first. */
    fun claudeMonths(): List<MonthUsage> {
        val usage = claudeUsage.value
        val now = MonthUsage(usage.month, usage.inputByModel, usage.outputByModel)
        return listOf(now) + claudeUsageHistory.value
    }

    /** Downloaded songs' translations go up in batches, at half price, rather than at once. */
    val downloadTranslationsBatch = MutableStateFlow(false)

    /** How often, in hours, watched playlists are looked at for new songs. */
    val aheadWatchHours = MutableStateFlow(24)

    /** "Keep every Claude answer" — see [com.music.bitchord.data.lyrics.LyricsTranslation.keepClaudeAlways]. */
    val keepClaudeTranslations = MutableStateFlow(true)

    /** The kept store's limit, in megabytes. */
    val keptStoreLimitMb = MutableStateFlow(100)

    /** Dollars per million input and output tokens, by model; the newest Haiku's rates for anything unknown. */
    fun claudePricePerMillion(model: String): Pair<Double, Double> {
        // Tokens that went through a batch are billed at half the list price.
        val suffix = com.music.bitchord.data.lyrics.LyricsTranslation.BATCH_MODEL_SUFFIX
        if (model.endsWith(suffix)) {
            val (input, output) = claudePricePerMillion(model.removeSuffix(suffix))
            return input / 2 to output / 2
        }
        // Input read back from the prompt cache: a tenth of the input price, a twentieth on Sonnet 5.5.
        val read = com.music.bitchord.data.lyrics.LyricsTranslation.CACHE_READ_SUFFIX
        if (model.endsWith(read)) {
            val base = model.removeSuffix(read)
            val factor = if (base == com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_SONNET) 0.05 else 0.1
            return claudePricePerMillion(base).first * factor to 0.0
        }
        // Written to it for five minutes: a quarter more than the input price.
        val write = com.music.bitchord.data.lyrics.LyricsTranslation.CACHE_WRITE_SUFFIX
        if (model.endsWith(write)) return claudePricePerMillion(model.removeSuffix(write)).first * 1.25 to 0.0
        return when (model) {
            com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_SONNET -> 2.0 to 10.0
            // $10 per 1,000 searches, tallied one per search as if a token.
            WEB_SEARCH_MODEL -> 10_000.0 to 0.0
            else -> 0.10 to 0.50
        }
    }

    private fun currentMonth(): String = java.time.YearMonth.now().toString()

    private fun currentDay(): String = java.time.LocalDate.now().toString()

    /**
     * Plays a looping video behind the cover art on the player when one is
     * published for the track — Spotify's Canvas, Apple's motion artwork.
     *
     * Costs a video stream on top of the audio one and reaches three
     * services that have nothing to do with playback, so it stays a switch —
     * but it is the better default, and most tracks resolve to no canvas at
     * all. See [CanvasRepository][com.music.bitchord.data.canvas.CanvasRepository].
     */
    val animatedCanvas = MutableStateFlow(true)

    /**
     * Whether [animatedCanvas] is allowed to actually stream on a metered
     * connection, as distinct from the switch that turns the feature off
     * altogether.
     *
     * Off by default. A canvas clip loops for as long as its track plays,
     * and every loop past the first re-fetches the same few seconds of video
     * — see [CanvasCache][com.music.bitchord.data.canvas.CanvasCache] for why
     * that costs network at all rather than being answered from a buffer —
     * so a few-second clip behind a four-minute track on cellular is not a
     * flat video cost, it is that cost repeated dozens of times per song.
     * That is the shape of the reported 8GB day: still art costs nothing
     * here and stays up regardless of this setting.
     */
    val canvasOverCellular = MutableStateFlow(false)

    // KO: off unless a sp_dc token was saved: Canvas needs one, and the other animated covers do not.
    val disableSpotifyCanvas = MutableStateFlow(true)

    /** Automatically collapses the lower controls after Spotify Canvas settles. KO: off by default. */
    val spotifyCanvasAutoHide = MutableStateFlow(false)

    /** Tries Spotify before Apple Music and the other animated-art providers. */
    val prioritizeSpotifyCanvas = MutableStateFlow(false)
    val effectiveSpotifyCanvasAutoHide = MutableStateFlow(false)
    val effectivePrioritizeSpotifyCanvas = MutableStateFlow(false)

    private fun updateEffectiveSpotifyCanvasSettings() {
        effectiveSpotifyCanvasAutoHide.value = spotifyCanvasAutoHide.value && !disableSpotifyCanvas.value
        effectivePrioritizeSpotifyCanvas.value = prioritizeSpotifyCanvas.value && !disableSpotifyCanvas.value
    }

    /**
     * Secondary artist art: a user-hosted artist-signature API used only when
     * Apple Music has no title logo. Blank URL means unconfigured and the
     * lookup is skipped entirely — there is no hosted default.
     */
    val signatureApiEnabled = MutableStateFlow(false)
    val signatureApiUrl = MutableStateFlow("")

    /**
     * Blows the player's cover art out to a full-bleed banner running off the
     * top of the screen, rather than sitting it in a square card.
     *
     * The treatment motion artwork has always had, applied to still sleeves too.
     * Off restores the card: the sleeve keeps its corners, its shadow and its
     * shrink-while-paused, and only a clip goes full-bleed. Phones only either
     * way — see the hero notes in
     * [NowPlayingScreen][com.music.bitchord.ui.player.NowPlayingScreen].
     */
    val fullBleedArtwork = MutableStateFlow(true)

    /**
     * The album and playlist page's answer to [fullBleedArtwork]: the sleeve
     * runs edge to edge off the top of the screen and dissolves into the page
     * colour, instead of sitting framed in the middle. Everything under it —
     * the page colour, title, credit and buttons — stays as it is. Off by
     * default, the framed sleeve being the page's own look.
     */
    val fullBleedDetailArtwork = MutableStateFlow(false)

    /** Shows the track's total duration at the end of the player scrubber. */
    val showTotalDuration = MutableStateFlow(false)

    /**
     * What the main player stands on below the artwork.
     *
     * [PlayerTheme.DEFAULT] because that is the look people asked to have back,
     * and because the alternatives each give something up: see
     * [ArtworkMesh][com.music.bitchord.ui.player.ArtworkMesh] for what
     * [PlayerTheme.LEGACY]'s quantiser does to a cover that is nine-tenths black
     * with a red stripe (a red screen), and
     * [ArtworkMeshBackdrop][com.music.bitchord.ui.player.ArtworkMeshBackdrop] for
     * its cost (blobs that drift are a full-screen blur redrawn while they move,
     * where a mesh is drawn once per track and then composited).
     */
    val playerTheme = MutableStateFlow(PlayerTheme.DEFAULT)

    /** Restores the expanded player to the surface the listener left open. */
    val lastPlayerScreen = MutableStateFlow(LastPlayerScreen.MAIN)

    /**
     * Time-synced lyrics on the player, lit up as they are sung.
     *
     * On by default — it is most of the point of the player screen — but it
     * reaches third-party lyric databases for every track played, so it stays
     * a switch, and [lyricsSources] narrows which of them get asked.
     */
    val syncedLyrics = MutableStateFlow(true)

    /** Play on again when headphones connect, for a pause in the last half hour. See HeadphoneResume. */
    val resumeOnHeadphones = MutableStateFlow(true)

    /** Translate a song as it downloads, and keep downloaded songs' translations out of the cache. */
    val keepDownloadTranslations = MutableStateFlow(true)

    /** Show the full-screen lyrics over the lock screen. See LockScreenLyrics. */
    val lockScreenLyrics = MutableStateFlow(false)

    /** The seek bar drawn as the song's waveform, where one is known. Off unless chosen. */
    val waveformSeekBar = MutableStateFlow(false)

    /** The translation and pronunciation lines under each lyric: 0 small, 1 normal, 2 large. */
    val lyricsSubLineSize = MutableStateFlow(1)

    /** Translating ahead asks Android 16 to show its progress as a Live Update. */
    val aheadLiveUpdates = MutableStateFlow(true)

    /** Also songs heard but not downloaded, from the cache once read ahead whole. */
    val waveformPlayed = MutableStateFlow(true)

    /** The databases [syncedLyrics] may ask. Empty is the same as off. */
    val lyricsSources = MutableStateFlow(LyricsSource.offered.toSet())

    /**
     * The order [lyricsSources] are asked in — see [LyricsRepository][com.music.bitchord.data.lyrics.LyricsRepository]:
     * every enabled source is asked at once, but a higher-priority one still
     * pending is never preempted by a lower one that happened to answer first.
     * Reordered from Settings, so this is a full permutation of
     * [LyricsSource.offered] rather than a subset — enabling and ordering are
     * independent choices.
     */
    val lyricsSourceOrder = MutableStateFlow<List<LyricsSource>>(LyricsSource.offered)

    /**
     * Off, the highest-priority source to answer at all is taken as the
     * lyrics, word-synced or not. On, a merely line-synced answer is held as
     * a fallback while the rest of [lyricsSourceOrder] is still checked for a
     * word-synced one — worth the extra network calls to some, not to others,
     * which is why it defaults off rather than being how [LyricsRepository]
     * always behaved.
     */
    val prioritizeSyllableSync = MutableStateFlow(false)

    /**
     * Disk budget for cached audio. [AudioCache][com.music.bitchord.playback.AudioCache] evicts past it.
     * [UNLIMITED_CACHE_LIMIT_BYTES] means no ceiling of the app's own.
     */
    val audioCacheLimitBytes = MutableStateFlow(DEFAULT_CACHE_LIMIT_BYTES)

    /**
     * Whether Library's "On device" shelf carries the Cached songs folder —
     * the YouTube tracks the song cache is holding. Off by
     * default: the cache is an implementation detail most people never need
     * to look inside.
     */
    val showCacheFolder = MutableStateFlow(false)

    // ── Replay ──────────────────────────────────────────────────────────────

    /**
     * Whether Replay may work out a genre chart.
     *
     * Its own switch because it is the one part of Replay that isn't purely
     * local: everything else on that page is counted on this device and never
     * leaves it, while a genre has to be looked up by artist name — see
     * [ArtistFacts][com.music.bitchord.data.stats.ArtistFacts]. On by default,
     * since it sends a name and nothing else and the answer is what makes a
     * quarter of the page exist; off, the genre chart simply isn't drawn.
     */
    val replayGenres = MutableStateFlow(true)

    // ── Library ─────────────────────────────────────────────────────────────

    /** Hides short clips, recorder output and non-music formats from Local Music. */
    val filterNonMusicAudio = MutableStateFlow(true)

    val localMusicSort = MutableStateFlow(LocalMusicSort.TITLE_ASC)
    val downloadedMusicSort = MutableStateFlow(LocalMusicSort.TITLE_ASC)
    val localMusicViewType = MutableStateFlow(LibraryViewType.LIST)
    val downloadedMusicViewType = MutableStateFlow(LibraryViewType.LIST)
    /** Layout used by the Recents shelf on Play; compact tracks are the default. */
    val librarySort = MutableStateFlow(LibrarySort.DEFAULT)

    /**
     * Each album/playlist page's track-list order, keyed by browse id —
     * Spotify-style, every page keeps its own. A page never touched reads as
     * [SongSort.DEFAULT].
     */
    val detailSongSorts = MutableStateFlow<Map<String, SongSort>>(emptyMap())

    /** Empty means every MediaStore folder; otherwise this is a persisted SAF tree URI. */
    val localMusicFolderUri = MutableStateFlow("")

    // ── WebDAV ────────────────────────────────────────────────────────────

    /**
     * Remote music library over WebDAV (e.g. Nextcloud's Music folder).
     *
     * The URL and username live in plain prefs like every other setting; the
     * password is mirrored out of [AuthStore] so it stays encrypted at rest
     * and out of backup exports — see [exportPrefs]. Empty URL means
     * unconfigured, and the library simply reads as empty.
     */
    val webdavUrl = MutableStateFlow("")
    val webdavUsername = MutableStateFlow("")
    val webdavPassword = MutableStateFlow("")

    // ── SMB ───────────────────────────────────────────────────────────────

    /**
     * Remote music library on an SMB file share (a NAS, a Windows box).
     *
     * Stored like the WebDAV settings: host, share, base folder and username
     * in plain prefs, the password mirrored out of [AuthStore] so it stays
     * encrypted at rest and out of backup exports. Empty host or share means
     * unconfigured, and the library simply reads as empty.
     */
    val smbHost = MutableStateFlow("")
    val smbShare = MutableStateFlow("")
    val smbBasePath = MutableStateFlow("")
    val smbUsername = MutableStateFlow("")
    val smbPassword = MutableStateFlow("")

    /**
     * Browse ids of the playlists pinned to the top of the Library tab, in the
     * order they were pinned.
     *
     * A [List] rather than a [Set]: pin order is part of what a pin means here —
     * the whole point is a small, hand-picked front row, and a set would leave
     * that order to hash iteration. Capped at [MAX_PINNED_PLAYLISTS] by
     * [togglePinnedPlaylist], the only way this is ever written.
     */
    val pinnedPlaylists = MutableStateFlow<List<String>>(emptyList())

    /** How many playlists [pinnedPlaylists] can hold at once. */
    const val MAX_PINNED_PLAYLISTS = 5

    // ── Scrobbling ──────────────────────────────────────────────────────

    /** One release gate shared by the settings UI and the playback service. */
    val scrobblingAvailable = true

    val lastfmEnabled = MutableStateFlow(false)
    val lastfmUsername = MutableStateFlow("")
    val lastfmSessionKey = MutableStateFlow("")
    val lastfmApiKey = MutableStateFlow("")
    val lastfmSecret = MutableStateFlow("")
    val lastfmEndpoint = MutableStateFlow("")
    val lastfmScrobbleEnabled = MutableStateFlow(false)
    val lastfmNowPlaying = MutableStateFlow(false)
    val lastfmPrimaryArtistOnly = MutableStateFlow(false)
    val scrobbleMinDuration = MutableStateFlow(30)
    val scrobbleDelayPercent = MutableStateFlow(0.5f)
    val scrobbleDelaySeconds = MutableStateFlow(180)
    val listenBrainzEnabled = MutableStateFlow(false)
    val listenBrainzToken = MutableStateFlow("")
    val listenBrainzPrimaryArtistOnly = MutableStateFlow(false)
    val spotifySpdcToken = MutableStateFlow("")

    // ── Discord Rich Presence ───────────────────────────────────────────

    /**
     * The connected Discord account's token, mirrored out of [AuthStore] so
     * [PlaybackService][com.music.bitchord.playback.PlaybackService] can pick
     * up a login without polling for one. Empty means not connected.
     *
     * Only the mirror is here — the persisted copy is encrypted, because unlike
     * a scrobbler key this one is the account itself.
     */
    val discordToken = MutableStateFlow("")

    /**
     * Who the token belongs to, cached at login. Kept so the settings screen
     * can show the account without a round trip every time it opens, and can
     * still show it offline.
     */
    val discordUsername = MutableStateFlow("")
    val discordName = MutableStateFlow("")
    val discordAvatar = MutableStateFlow("")

    val discordRpcEnabled = MutableStateFlow(true)

    /** Put the track title on the bold profile line, in place of the artist. */
    val discordUseDetails = MutableStateFlow(false)

    /** Show measured Hi-Res, Lossless, or Dolby specs on the presence card. */
    val discordShowAudioQuality = MutableStateFlow(true)

    /** Reveals the presence-shape controls: status, activity type/name, buttons. */
    val discordAdvancedMode = MutableStateFlow(false)

    val discordStatus = MutableStateFlow("online")
    val discordActivityType = MutableStateFlow("listening")

    /** Overrides the "Listening to ___" line; empty means the app's own name. */
    val discordActivityName = MutableStateFlow("")

    val discordButton1Text = MutableStateFlow("")
    val discordButton1Visible = MutableStateFlow(true)
    val discordButton2Text = MutableStateFlow("")
    val discordButton2Visible = MutableStateFlow(true)

    /** The notice about what connecting an account actually does has been read. */
    val discordInfoDismissed = MutableStateFlow(false)

    /** Published by PlaybackService so the UI can open the system equalizer. */
    val audioSessionId = MutableStateFlow(0)

    /**
     * True only while a Automix transition that is actually *mixing* is
     * audible — one that beat-matched, cued the incoming track into its
     * arrangement, or rode a filter.
     *
     * Deliberately not "a crossfade is running". The fallback case, where
     * neither track was analysed in time and the incoming one starts from 0:00
     * under a plain equal-power fade, is exactly what this must stay dark for:
     * the whole point is that seeing it means the analysis landed and did
     * something a plain crossfade could not.
     */
    val smartMixInProgress = MutableStateFlow(false)

    /**
     * The Automix blend in flight — its progress and the beat it runs on — or
     * null between blends. Published by the crossfade controller every fade
     * tick; read it in draw, not in composition.
     */
    val smartMixBlend = MutableStateFlow<MixBlend?>(null)

    /** The Automix blend in flight laid out for the mix popup, or null between blends. */
    val smartMixView = MutableStateFlow<MixTransitionView?>(null)

    /** How far through [smartMixView]'s blend playback is, 0..1. Read it in draw. */
    val smartMixProgress = MutableStateFlow(0f)

    /**
     * The *next* Automix transition laid out for the mix popup, as the plan
     * stands right now — for a popup opened by hand from the player's menu
     * between blends. Only published while [mixViewOpen], and null whenever
     * [smartMixView] has a blend to show instead.
     */
    val smartMixPreview = MutableStateFlow<MixTransitionView?>(null)

    /** The mix popup is up. Written by the player; tells the crossfade controller someone is looking. */
    val mixViewOpen = MutableStateFlow(false)

    /**
     * True while a version switch is fetching and analysing the other cut
     * before playback actually moves. Drains into the loading bar drawn along
     * the scrubber itself — `ThinSlider.loading` — so the wait reads as work
     * in progress rather than as a player frozen on a version that is about to
     * change, and lights the toggle button's spinner through the half of the
     * switch that has nothing else showing.
     */
    val versionAlignmentInProgress = MutableStateFlow(false)


    /**
     * How much of the *upcoming* transition has been analysed, for stats for
     * nerds. Published by the crossfade controller, which is the only thing
     * that knows which two tracks the next transition is between.
     */
    val smartAnalysis = MutableStateFlow(SmartAnalysis())

    /**
     * Automix's detailed line for stats for nerds: each song's analysis while
     * it waits, then the planned mix (a loop mix's loops and tempo ramp, a
     * blend's length and stretch, or why the pair isn't beatmatched). Published
     * by the crossfade controller; null while Automix is off.
     */
    val automixDetail = MutableStateFlow<String?>(null)

    /** KO: [automixDetail] in a few words for the stats line over the artwork; see [AutomixSummary]. */
    val automixSummary = MutableStateFlow<com.music.bitchord.playback.smart.AutomixSummary?>(null)

    /**
     * Where on the *playing* track the next transition is planned to happen, as
     * fractions of its duration, or null when there is nothing worth drawing.
     *
     * Only published once both tracks are measured. Before that the planner is
     * still working from a fallback window that moves as evidence arrives, and
     * a marker that slides around the bar would be worse than no marker.
     */
    val smartTransitionWindow = MutableStateFlow<TransitionWindow?>(null)

    /**
     * A temporary cap on [effectiveAudioQuality], for as long as something other
     * than this phone's own speaker is playing — the BitChord watch app, whose
     * audio goes over a Bluetooth link that cannot keep up with lossless. Never
     * persisted, never shown: the listener's own settings are untouched, and
     * apply again the moment the phone takes the music back.
     */
    val streamCeilingOverride = MutableStateFlow<AudioQuality?>(null)

    /** The ceiling that applies to a stream started right now. */
    val effectiveAudioQuality: AudioQuality
        get() = ceilingFor(
            wifi = audioQualityWifi.value,
            cellular = audioQualityCellular.value,
            metered = meteredConnection.value,
            override = streamCeilingOverride.value,
        )

    /**
     * [effectiveAudioQuality] from values a caller already holds — a screen
     * that collected the four flows so it recomposes when any of them moves.
     */
    fun ceilingFor(
        wifi: AudioQuality,
        cellular: AudioQuality,
        metered: Boolean?,
        override: AudioQuality?,
    ): AudioQuality {
        val chosen = if (metered == true) cellular else wifi
        val cap = override ?: return chosen
        return if (chosen.ordinal > cap.ordinal) cap else chosen
    }

    /**
     * Whether a download may start on the connection in hand.
     *
     * A null [meteredConnection] means there is no active network, and that is
     * deliberately allowed through: a download with nothing to download over
     * fails on the network and says so, which is true, where refusing it here
     * would blame a Wi-Fi setting for an outage.
     */
    val downloadsAllowedNow: Boolean
        get() = !wifiOnlyDownloads.value || meteredConnection.value != true

    /**
     * [authStore] is the application's own, passed in rather than opened again:
     * each open of the encrypted store is a keystore round trip, and a second
     * one here was a measurable slice of cold start.
     */
    fun init(context: Context, authStore: AuthStore) {
        prefs = context.getSharedPreferences("bitchord_settings", Context.MODE_PRIVATE)
        secrets = com.music.bitchord.auth.EncryptedPrefs.open(context, "bitchord_secrets", "bitchord_secrets_plain")
        moveSecrets()
        this.authStore = authStore
        moveSecretsOutOfSettings()
        com.music.bitchord.data.spotify.LocalPlaylistStore.init(context)
        com.music.bitchord.data.OfflinePlaylists.init(
            context,
            likedTitle = context.getString(com.music.bitchord.R.string.auto_liked),
        )
        readAll()
        watchConnection(context)
    }

    /**
     * Re-reads every setting off disk.
     *
     * The one caller is an import ([Backup][com.music.bitchord.data.stats.Backup]),
     * which writes the whole preference file underneath these flows. Nothing
     * else in the app changes a preference without going through the setter
     * beside it, so nothing else has a reason to ask.
     *
     * Deliberately not re-registering the network callback: that watches the
     * device, not the preferences, and a second one would have both firing.
     */
    fun reload() {
        if (!this::prefs.isInitialized) return
        readAll()
    }

    /**
     * Credentials ([SECRETS]) live in [authStore]'s encrypted file, not this
     * one: this file is in Android's Auto Backup, so a scrobbler session key or
     * the Spotify cookie kept here was copied to the cloud in plain text and
     * came back on any phone restored from it.
     *
     * Older versions kept them here, so they are moved once — and also after an
     * Auto Backup restore from such a version, which writes them back. A value
     * already in the encrypted store wins: it is the one written since.
     */
    private fun moveSecretsOutOfSettings() {
        val stale = SECRETS.filter { prefs.contains(it) }
        if (stale.isEmpty()) return
        stale.forEach { key ->
            val value = prefs.getString(key, null)
            if (!value.isNullOrEmpty() && !authStore.hasSettingSecret(key)) {
                authStore.setSettingSecret(key, value)
            }
        }
        prefs.edit().apply { stale.forEach { remove(it) } }.apply()
    }

    // One store for the credentials: this build's own encrypted [secrets], where
    // every key saved since ko.17 already is. Upstream's store in [authStore] is
    // read only as a fallback, for a key a 1.10 build of upstream wrote there.
    private fun secret(key: String): String =
        secrets.getString(key, null)?.takeIf { it.isNotEmpty() } ?: authStore.settingSecret(key).orEmpty()

    private fun putSecret(key: String, value: String) {
        secrets.edit().putString(key, value).apply()
    }

    private fun readAll() {
        migrateSingleQuality()
        audioQualityWifi.value = readQuality(KEY_QUALITY_WIFI)
        audioQualityCellular.value = readQuality(KEY_QUALITY_CELLULAR)
        upgradeLengthSlackSeconds.value = prefs.getInt(
            KEY_UPGRADE_LENGTH_SLACK_SECONDS,
            DEFAULT_UPGRADE_LENGTH_SLACK_SECONDS,
        ).coerceIn(MIN_UPGRADE_LENGTH_SLACK_SECONDS, MAX_UPGRADE_LENGTH_SLACK_SECONDS)
        migrateDownloadQuality()
        downloadQuality.value = readDownloadQuality()
        wifiOnlyDownloads.value = prefs.getBoolean(KEY_WIFI_ONLY_DOWNLOADS, true)
        exportDownloads.value = prefs.getBoolean(KEY_EXPORT_DOWNLOADS, false)
        syncDownloadedPlaylists.value = prefs.getBoolean(KEY_SYNC_DOWNLOADED_PLAYLISTS, false)
        downloadLikedSongs.value = prefs.getBoolean(KEY_DOWNLOAD_LIKED_SONGS, false)
        crossfadeSeconds.value = prefs.getInt(KEY_CROSSFADE, 0)
        smartFadeEnabled.value = prefs.getBoolean(KEY_SMART_FADE, false)
        _autoMixArtwork.value = AutoMixArtworkPreferences(
            artTransition = prefs.getBoolean(KEY_AUTOMIX_ART_TRANSITION, false),
            miniPlayerTransition = prefs.getBoolean(KEY_AUTOMIX_MINI_ART_TRANSITION, false),
        )
        sleepTimerFadeOut.value = prefs.getBoolean(KEY_SLEEP_TIMER_FADE_OUT, true)
        automixPerformanceMode.value = runCatching {
            AutomixPerformanceMode.valueOf(
                prefs.getString(KEY_AUTOMIX_PERFORMANCE_MODE, null) ?: AutomixPerformanceMode.BALANCED.name,
            )
        }.getOrDefault(AutomixPerformanceMode.BALANCED)
        skipSilence.value = prefs.getBoolean(KEY_SKIP_SILENCE, false)
        outputPcmMode.value = runCatching {
            OutputPcmMode.valueOf(
                prefs.getString(KEY_OUTPUT_PCM_MODE, OutputPcmMode.PCM_16.name)
                    ?: OutputPcmMode.PCM_16.name,
            )
        }.getOrDefault(OutputPcmMode.PCM_16)
        preferUsbDac.value = prefs.getBoolean(KEY_PREFER_USB_DAC, false)
        bitPerfectMode.value = runCatching {
            BitPerfectMode.valueOf(prefs.getString(KEY_BIT_PERFECT_MODE, null) ?: BitPerfectMode.OFF.name)
        }.getOrDefault(BitPerfectMode.OFF)
        usbAllowFixedVolume.value = prefs.getBoolean(KEY_USB_ALLOW_FIXED_VOLUME, false)
        convertForLimitedDac.value = prefs.getBoolean(KEY_CONVERT_FOR_LIMITED_DAC, false)
        loudnessNormalization.value = prefs.getBoolean(KEY_LOUDNESS_NORMALIZATION, true)
        loudnessOffOnSpeaker.value = prefs.getBoolean(KEY_LOUDNESS_OFF_ON_SPEAKER, true)
        dolbyAtmos.value = prefs.getBoolean(KEY_DOLBY_ATMOS, true)
        directSourceStream.value = prefs.getBoolean(KEY_DIRECT_SOURCE_STREAM, false)
        youtubePremiumAudio.value = prefs.getBoolean(KEY_YOUTUBE_PREMIUM_AUDIO, false)
        spatialAudio.value = prefs.getBoolean(KEY_SPATIAL_AUDIO, false)
        equalizerEnabled.value = prefs.getBoolean(KEY_EQ_ENABLED, false)
        equalizerMode.value = runCatching {
            EqualizerMode.valueOf(prefs.getString(KEY_EQ_MODE, null) ?: EqualizerMode.DYNAMIC.name)
        }.getOrDefault(EqualizerMode.DYNAMIC)
        equalizerToneX.value = prefs.getInt(KEY_EQ_TONE_X, 0).coerceIn(-EqLayout.TONE_STEPS, EqLayout.TONE_STEPS)
        equalizerToneY.value = prefs.getInt(KEY_EQ_TONE_Y, 0).coerceIn(-EqLayout.TONE_STEPS, EqLayout.TONE_STEPS)
        equalizerFocused.value = prefs.getBoolean(KEY_EQ_FOCUSED, false)
        equalizerBalance.value = prefs.getFloat(KEY_EQ_BALANCE, 0f).coerceIn(-1f, 1f)
        equalizerBands.value = readEqualizerBands()
        equalizerPreset.value = EqualizerPreset.matching(equalizerBands.value)
        playbackSpeed.value = prefs.getFloat(KEY_SPEED, 1.0f)
        themeMode.value = runCatching {
            ThemeMode.valueOf(prefs.getString(KEY_THEME, null) ?: "DARK")
        }.getOrDefault(ThemeMode.DARK)
        appFont.value = runCatching {
            AppFont.valueOf(prefs.getString(KEY_APP_FONT, null) ?: AppFont.DEFAULT.name)
        }.getOrDefault(AppFont.DEFAULT)
        autoplay.value = prefs.getBoolean(KEY_AUTOPLAY, true)
        shuffleEnabled.value = prefs.getBoolean(KEY_SHUFFLE_ENABLED, false)
        repeatMode.value = prefs.getInt(KEY_REPEAT_MODE, Player.REPEAT_MODE_OFF)
        showNerdStats.value = prefs.getBoolean(KEY_NERD_STATS, false)
        showBestPart.value = prefs.getBoolean(KEY_BEST_PART, true)
        showListenTogetherButton.value = prefs.getBoolean(KEY_LISTEN_TOGETHER_BUTTON, false)
        reduceAnimation.value = prefs.getBoolean(KEY_REDUCE_ANIMATION, false)
        onboardingComplete.value = prefs.getBoolean(KEY_ONBOARDING_COMPLETE, false)
        highPerformanceMode.value = prefs.getBoolean(KEY_HIGH_PERFORMANCE_MODE, false)
        performanceRefreshRate.value = normalizePerformanceRefreshRate(
            prefs.getInt(KEY_PERFORMANCE_REFRESH_RATE, DEFAULT_PERFORMANCE_REFRESH_RATE),
        )
        stopOnTaskRemoved.value = prefs.getBoolean(KEY_STOP_ON_TASK_REMOVED, false)
        independentVolume.value = prefs.getBoolean(KEY_INDEPENDENT_VOLUME, false)
        appVolume.value = prefs.getFloat(KEY_APP_VOLUME, 1f).coerceIn(0f, 1f)
        hideVolumeBar.value = prefs.getBoolean(KEY_HIDE_VOLUME_BAR, false)
        hideStatusBarInPlayer.value = prefs.getBoolean(KEY_HIDE_STATUS_BAR_IN_PLAYER, false)
        hideSongStatus.value = prefs.getBoolean(KEY_HIDE_SONG_STATUS, false)
        hideLyricsPreview.value = prefs.getBoolean(KEY_HIDE_LYRICS_PREVIEW, false)
        lyricsCardLogo.value = prefs.getBoolean(KEY_LYRICS_CARD_LOGO, true)
        showQueueHistory.value = prefs.getBoolean(KEY_SHOW_QUEUE_HISTORY, false)
        swipeToPlayNext.value = prefs.getBoolean(KEY_SWIPE_TO_PLAY_NEXT, false)
        dontRepeatSuggestions.value = prefs.getBoolean(KEY_DONT_REPEAT_SUGGESTIONS, false)
        preferMusicOnly.value = prefs.getBoolean(KEY_PREFER_MUSIC_ONLY, false)
        hideRecents.value = prefs.getBoolean(KEY_HIDE_RECENTS, false)
        hideHomeVideos.value = prefs.getBoolean(KEY_HIDE_HOME_VIDEOS, false)
        hideTopPicks.value = prefs.getBoolean(KEY_HIDE_TOP_PICKS, false)
        hideHomeMoods.value = prefs.getBoolean(KEY_HIDE_HOME_MOODS, false)
        squareVideoThumbnails.value = prefs.getBoolean(KEY_SQUARE_VIDEO_THUMBNAILS, false)
        VideoThumbnails.square = squareVideoThumbnails.value
        smartVersionAlignment.value = prefs.getBoolean(KEY_SMART_VERSION_ALIGNMENT, true)
        reduceDynamicBlur.value = prefs.getBoolean(KEY_REDUCE_BLUR, false)
        disableBlendEffects.value = prefs.getBoolean(KEY_DISABLE_BLEND_EFFECTS, false)
        liquidGlass.value = prefs.getBoolean(KEY_LIQUID_GLASS, false)
        glassPerformance.value = prefs.getBoolean(KEY_GLASS_PERFORMANCE, false)
        progressiveBlur.value = prefs.getBoolean(KEY_PROGRESSIVE_BLUR, false)
        lyricsBlur.value = prefs.getBoolean(KEY_LYRICS_BLUR, true)
        lyricsOffsetMs.value = prefs.getInt(KEY_LYRICS_OFFSET_MS, 0)
            .coerceIn(MIN_LYRICS_OFFSET_MS, MAX_LYRICS_OFFSET_MS)
        translationLanguage.value = prefs.getString(KEY_TRANSLATION_LANGUAGE, "").orEmpty()
        claudeApiKey.value = secrets.getString(KEY_CLAUDE_API_KEY, "").orEmpty()
        claudeTranslation.value = prefs.getBoolean(KEY_CLAUDE_TRANSLATION, false)
        autoClaudeTranslation.value = prefs.getBoolean(KEY_AUTO_CLAUDE_TRANSLATION, false)
        welcomeGuideState.value = prefs.getInt(KEY_WELCOME_GUIDE_STATE, 0)
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeApiKey = claudeApiKey.value
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeEnabled = claudeTranslation.value
        claudeModel.value = prefs.getString(KEY_CLAUDE_MODEL, null)
            ?: com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_HAIKU
        claudeSpeech.value = prefs.getString(KEY_CLAUDE_SPEECH, null)
            ?: com.music.bitchord.data.lyrics.LyricsTranslation.SPEECH_AUTO
        claudeMode.value = prefs.getString(KEY_CLAUDE_MODE, null)
            ?: com.music.bitchord.data.lyrics.LyricsTranslation.MODE_NATURAL
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeModel = claudeModel.value
        com.music.bitchord.data.lyrics.LyricsTranslation.translationSpeech = claudeSpeech.value
        com.music.bitchord.data.lyrics.LyricsTranslation.translationMode = claudeMode.value
        claudeUsage.value = readClaudeUsage()
        claudeUsageHistory.value = readUsageHistory()
        keepClaudeTranslations.value = prefs.getBoolean(KEY_KEEP_CLAUDE_TRANSLATIONS, true)
        keptStoreLimitMb.value = prefs.getInt(KEY_KEPT_STORE_LIMIT_MB, 100)
        downloadTranslationsBatch.value = prefs.getBoolean(KEY_DOWNLOAD_TRANSLATIONS_BATCH, false)
        aheadWatchHours.value = prefs.getInt(KEY_AHEAD_WATCH_HOURS, 24)
        com.music.bitchord.data.lyrics.LyricsTranslation.keepClaudeAlways = keepClaudeTranslations.value
        com.music.bitchord.data.lyrics.LyricsTranslation.keptLimitBytes = keptStoreLimitMb.value * 1024L * 1024L
        com.music.bitchord.data.lyrics.LyricsTranslation.usageSink = ::recordClaudeUsage
        com.music.bitchord.data.lyrics.LyricsTranslation.searchSink = { searches -> recordClaudeUsage(WEB_SEARCH_MODEL, searches.toLong(), 0L) }
        songBackground.value = prefs.getBoolean(KEY_SONG_BACKGROUND, false)
        songBackgroundWiden.value = prefs.getBoolean(KEY_SONG_BACKGROUND_WIDEN, true)
        com.music.bitchord.data.lyrics.SongBackgrounds.enabled = songBackground.value
        com.music.bitchord.data.lyrics.SongBackgrounds.widenWhenMissing = songBackgroundWiden.value
        songBackgroundSonnet.value = prefs.getBoolean(KEY_SONG_BACKGROUND_SONNET, false)
        queueTidyAuto.value = prefs.getBoolean(KEY_QUEUE_TIDY_AUTO, false)
        furiganaHangul.value = prefs.getBoolean(KEY_FURIGANA_HANGUL, false)
        whatsNewSeen.value = prefs.getString(KEY_WHATS_NEW_SEEN, null).orEmpty()
        spotifyClaudeMatch.value = prefs.getBoolean(KEY_SPOTIFY_CLAUDE_MATCH, true)
        whatsNewNever.value = prefs.getBoolean(KEY_WHATS_NEW_NEVER, false)
        lyricsHintsSeen.value = prefs.getStringSet(KEY_LYRICS_HINTS_SEEN, null)?.toSet().orEmpty()
        radioFreshDays.value = prefs.getInt(KEY_RADIO_FRESH_DAYS, 0).takeIf { it in RADIO_FRESH_DAY_CHOICES } ?: 0
        radioFreshDrop.value = prefs.getBoolean(KEY_RADIO_FRESH_DROP, false)
        bluetoothLyrics.value = prefs.getBoolean(KEY_BLUETOOTH_LYRICS, false)
        bluetoothLyricsEarphones.value = prefs.getBoolean(KEY_BLUETOOTH_LYRICS_EARPHONES, false)
        bluetoothLyricsShow.value = prefs.getInt(KEY_BLUETOOTH_LYRICS_SHOW, BLUETOOTH_LYRICS_TRANSLATION_OR_ORIGINAL)
            .coerceIn(BLUETOOTH_LYRICS_ORIGINAL, BLUETOOTH_LYRICS_TRANSLATION_OR_ORIGINAL)
        // A beta build asks for betas until told otherwise: it came from that channel.
        betaUpdates.value = prefs.getBoolean(KEY_BETA_UPDATES, com.music.bitchord.BuildConfig.KO_BETA)
        com.music.bitchord.data.lyrics.SongBackgrounds.researchModel = researchModelFor(songBackgroundSonnet.value)
        // The listener's groups of one song, for radio and AutoPlay; kept in this file so a settings backup carries them.
        com.music.bitchord.playback.SameSongLinks.load(prefs.getString(KEY_SAME_SONG_LINKS, null))
        com.music.bitchord.playback.SameSongLinks.sink = { encoded -> prefs.edit().putString(KEY_SAME_SONG_LINKS, encoded).apply() }
        com.music.bitchord.playback.QueueBuilder.linkedSink = { left, kept, keptId ->
            com.music.bitchord.data.TrackLog.i("Radio", "left out \"${left.title}\" (${left.videoId}): grouped by you with \"$kept\"", about = keptId)
        }
        claudeMonthlyCap.value = prefs.getFloat(KEY_CLAUDE_MONTHLY_CAP, 0f).toDouble()
        moneyDisplay.value = prefs.getString(KEY_MONEY_DISPLAY, null)
            ?.takeIf { it == MONEY_USD || it == MONEY_KRW || it == MONEY_BOTH } ?: MONEY_BOTH
        krwPerUsd.value = prefs.getInt(KEY_KRW_PER_USD, DEFAULT_KRW_PER_USD)
            .takeIf { it in MIN_KRW_PER_USD..MAX_KRW_PER_USD } ?: DEFAULT_KRW_PER_USD
        claudeCapWarnPercent.value = prefs.getInt(KEY_CLAUDE_CAP_WARN, 80)
        claudeDailyCap.value = prefs.getFloat(KEY_CLAUDE_DAILY_CAP, 0f).toDouble()
        claudeToday.value = prefs.getString(KEY_CLAUDE_TODAY, null)?.let { raw ->
            runCatching {
                val (day, usd) = raw.split('|', limit = 2)
                DayUsage(day, usd.toDouble())
            }.getOrNull()
        } ?: DayUsage()
        translateAheadChunk.value = prefs.getInt(KEY_TRANSLATE_AHEAD_CHUNK, 20).takeIf { it in 5..50 } ?: 20
        krwRateMode.value = prefs.getString(KEY_KRW_RATE_MODE, null)?.takeIf { it == RATE_AUTO || it == RATE_MANUAL } ?: RATE_AUTO
        krwRateSource.value = prefs.getString(KEY_KRW_RATE_SOURCE, null)
            ?.takeIf { it == RATE_SOURCE_ECB || it == RATE_SOURCE_EXIM } ?: RATE_SOURCE_ECB
        eximApiKey.value = secrets.getString(KEY_EXIM_API_KEY, "").orEmpty()
        cardFeePercent.value = prefs.getFloat(KEY_CARD_FEE_PERCENT, 0f).toDouble().coerceIn(0.0, 5.0)
        fetchedRate.value = prefs.getString(KEY_FETCHED_RATE, null)?.let { raw ->
            runCatching {
                val (krw, date, source, at) = raw.split('|', limit = 4)
                FetchedRate(krw.toDouble(), date, source, at.toLong())
            }.getOrNull()
        }?.takeIf { it.krw in MIN_KRW_PER_USD.toDouble()..MAX_KRW_PER_USD.toDouble() } ?: FetchedRate()
        recomputeKrwRate()
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeOverDailyBudget = ::claudeOverDailyBudget
        claudeSonnetStandIn.value = prefs.getBoolean(KEY_CLAUDE_SONNET_STAND_IN, true)
        claudeReading.value = prefs.getBoolean(KEY_CLAUDE_READING, true)
        floatingLyrics.value = prefs.getBoolean(KEY_FLOATING_LYRICS, false)
        floatingLyricsLocked.value = prefs.getBoolean(KEY_FLOATING_LYRICS_LOCKED, false)
        floatingLyricsSize.value = prefs.getString(KEY_FLOATING_LYRICS_SIZE, null) ?: FLOATING_MEDIUM
        floatingLyricsOpacity.value = prefs.getInt(KEY_FLOATING_LYRICS_OPACITY, 85)
        floatingLyricsShow.value = prefs.getString(KEY_FLOATING_LYRICS_SHOW, null) ?: FLOATING_BOTH
        floatingLyricsPinned.value = prefs.getBoolean(KEY_FLOATING_LYRICS_PINNED, false)
        floatingLyricsNextLine.value = prefs.getBoolean(KEY_FLOATING_LYRICS_NEXT_LINE, false)
        floatingLyricsEdge.value = prefs.getString(KEY_FLOATING_LYRICS_EDGE, null)
            ?.takeIf { it == FLOATING_EDGE_NONE || it == FLOATING_EDGE_SHADOW || it == FLOATING_EDGE_OUTLINE }
            ?: FLOATING_EDGE_NONE
        floatingLyricsTranslationColor.value = prefs.getString(KEY_FLOATING_LYRICS_COLOR, null)
            ?.takeIf { it in FLOATING_COLORS } ?: FLOATING_COLOR_WHITE
        floatingLyricsOffsetMs.value = prefs.getInt(KEY_FLOATING_LYRICS_OFFSET, 0)
            .coerceIn(-FLOATING_OFFSET_LIMIT_MS, FLOATING_OFFSET_LIMIT_MS)
        translateAheadIntro.value = prefs.getBoolean(KEY_TRANSLATE_AHEAD_INTRO, true)
        translateAheadModel.value = prefs.getString(KEY_TRANSLATE_AHEAD_MODEL, null)
            ?: com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_HAIKU
        translateAheadReading.value = prefs.getBoolean(KEY_TRANSLATE_AHEAD_READING, false)
        translateAheadFurigana.value = prefs.getBoolean(KEY_TRANSLATE_AHEAD_FURIGANA, false)
        com.music.bitchord.data.lyrics.LyricsTranslation.sonnetStandInEnabled = claudeSonnetStandIn.value
        pronunciationMode.value = prefs.getString(KEY_PRONUNCIATION_MODE, null)
            ?.takeIf { it == PRONOUNCE_FREE || it == PRONOUNCE_CLAUDE || it == PRONOUNCE_ROMAJI } ?: PRONOUNCE_FREE
        claudeReading.value = pronunciationMode.value == PRONOUNCE_CLAUDE
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeReadingEnabled = claudeReading.value
        claudeInstructions.value = prefs.getString(KEY_CLAUDE_INSTRUCTIONS, "").orEmpty().take(MAX_INSTRUCTIONS_CHARS)
        claudeInstructionsForMeaning.value = prefs.getBoolean(KEY_CLAUDE_INSTRUCTIONS_MEANING, false)
        com.music.bitchord.data.lyrics.LyricsTranslation.listenerInstructions = claudeInstructions.value
        com.music.bitchord.data.lyrics.LyricsTranslation.listenerInstructionsForMeaning = claudeInstructionsForMeaning.value
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeOverBudget = ::claudeOverBudget
        if (highPerformanceMode.value) {
            reduceAnimation.value = false
            reduceDynamicBlur.value = false
        }
        animatedCanvas.value = prefs.getBoolean(KEY_ANIMATED_CANVAS, true)
        canvasOverCellular.value = prefs.getBoolean(KEY_CANVAS_OVER_CELLULAR, false)
        // KO: never chosen — Canvas stays on for whoever already saved a token, off otherwise.
        disableSpotifyCanvas.value = prefs.getBoolean(KEY_DISABLE_SPOTIFY_CANVAS, secret(KEY_SPOTIFY_SPDC_TOKEN).isBlank())
        spotifyCanvasAutoHide.value = prefs.getBoolean(KEY_SPOTIFY_CANVAS_AUTO_HIDE, false)
        // KO: turned off once for everyone with the update that made off the default (the
        // update notes say so, and where to turn it back on); a later choice is kept.
        if (!prefs.getBoolean(KEY_KO_CANVAS_AUTO_HIDE_RESET, false)) {
            spotifyCanvasAutoHide.value = false
            prefs.edit().putBoolean(KEY_SPOTIFY_CANVAS_AUTO_HIDE, false).putBoolean(KEY_KO_CANVAS_AUTO_HIDE_RESET, true).apply()
        }
        prioritizeSpotifyCanvas.value = prefs.getBoolean(KEY_PRIORITIZE_SPOTIFY_CANVAS, false)
        updateEffectiveSpotifyCanvasSettings()
        signatureApiEnabled.value = prefs.getBoolean(KEY_SIGNATURE_API_ENABLED, false)
        signatureApiUrl.value = normalizeSignatureApiUrl(prefs.getString(KEY_SIGNATURE_API_URL, "").orEmpty())
        fullBleedArtwork.value = prefs.getBoolean(KEY_FULL_BLEED_ARTWORK, true)
        fullBleedDetailArtwork.value = prefs.getBoolean(KEY_FULL_BLEED_DETAIL_ARTWORK, false)
        showTotalDuration.value = prefs.getBoolean(KEY_SHOW_TOTAL_DURATION, false)
        // The old legacy mesh switch answers until a theme has been picked.
        playerTheme.value = runCatching {
            PlayerTheme.valueOf(prefs.getString(KEY_PLAYER_THEME, null).orEmpty())
        }.getOrElse {
            if (prefs.getBoolean(KEY_LEGACY_MESH_GRADIENT, false)) PlayerTheme.LEGACY else PlayerTheme.DEFAULT
        }
        lastPlayerScreen.value = runCatching {
            LastPlayerScreen.valueOf(
                prefs.getString(KEY_LAST_PLAYER_SCREEN, null) ?: LastPlayerScreen.MAIN.name,
            )
        }.getOrDefault(LastPlayerScreen.MAIN)
        syncedLyrics.value = prefs.getBoolean(KEY_SYNCED_LYRICS, true)
        resumeOnHeadphones.value = prefs.getBoolean(KEY_RESUME_ON_HEADPHONES, true)
        keepDownloadTranslations.value = prefs.getBoolean(KEY_KEEP_DOWNLOAD_TRANSLATIONS, true)
        lockScreenLyrics.value = prefs.getBoolean(KEY_LOCK_SCREEN_LYRICS, false)
        waveformSeekBar.value = prefs.getBoolean(KEY_WAVEFORM_SEEK_BAR, false)
        lyricsSubLineSize.value = prefs.getInt(KEY_LYRICS_SUB_SIZE, 1).coerceIn(0, 2)
        aheadLiveUpdates.value = prefs.getBoolean(KEY_AHEAD_LIVE_UPDATES, true)
        waveformPlayed.value = prefs.getBoolean(KEY_WAVEFORM_PLAYED, true)
        lyricsSources.value = readLyricsSources()
        lyricsSourceOrder.value = readLyricsSourceOrder()
        prioritizeSyllableSync.value = prefs.getBoolean(KEY_PRIORITIZE_SYLLABLE_SYNC, false)
        audioCacheLimitBytes.value = clampCacheLimit(prefs.getLong(KEY_CACHE_LIMIT, DEFAULT_CACHE_LIMIT_BYTES))
        showCacheFolder.value = prefs.getBoolean(KEY_SHOW_CACHE_FOLDER, false)
        lastfmEnabled.value = prefs.getBoolean(KEY_LASTFM_ENABLED, false)
        lastfmUsername.value = prefs.getString(KEY_LASTFM_USERNAME, "").orEmpty()
        lastfmSessionKey.value = secret(KEY_LASTFM_SESSION_KEY)
        lastfmApiKey.value = secret(KEY_LASTFM_API_KEY).ifBlank { BuildConfig.LASTFM_API_KEY }
        lastfmSecret.value = secret(KEY_LASTFM_SECRET).ifBlank { BuildConfig.LASTFM_SECRET }
        lastfmEndpoint.value = prefs.getString(KEY_LASTFM_ENDPOINT, "").orEmpty()
        lastfmScrobbleEnabled.value = prefs.getBoolean(KEY_LASTFM_SCROBBLE_ENABLED, false)
        lastfmNowPlaying.value = prefs.getBoolean(KEY_LASTFM_NOW_PLAYING, false) && lastfmScrobbleEnabled.value
        lastfmPrimaryArtistOnly.value = prefs.getBoolean(KEY_LASTFM_PRIMARY_ARTIST_ONLY, false)
        scrobbleMinDuration.value = prefs.getInt(KEY_SCROBBLE_MIN_DURATION, 30)
        scrobbleDelayPercent.value = prefs.getFloat(KEY_SCROBBLE_DELAY_PERCENT, 0.5f)
        scrobbleDelaySeconds.value = prefs.getInt(KEY_SCROBBLE_DELAY_SECONDS, 180)
        listenBrainzEnabled.value = prefs.getBoolean(KEY_LISTENBRAINZ_ENABLED, false)
        listenBrainzToken.value = secret(KEY_LISTENBRAINZ_TOKEN)
        listenBrainzPrimaryArtistOnly.value = prefs.getBoolean(KEY_LISTENBRAINZ_PRIMARY_ARTIST_ONLY, false)
        spotifySpdcToken.value = secret(KEY_SPOTIFY_SPDC_TOKEN)
        replayGenres.value = prefs.getBoolean(KEY_REPLAY_GENRES, true)
        filterNonMusicAudio.value = prefs.getBoolean(KEY_FILTER_NON_MUSIC_AUDIO, true)
        localMusicSort.value = readLocalMusicSort(KEY_LOCAL_MUSIC_SORT)
        downloadedMusicSort.value = readLocalMusicSort(KEY_DOWNLOADED_MUSIC_SORT)
        localMusicViewType.value = readLibraryViewType(KEY_LOCAL_MUSIC_VIEW_TYPE)
        downloadedMusicViewType.value = readLibraryViewType(KEY_DOWNLOADED_MUSIC_VIEW_TYPE)
        librarySort.value = prefs.getString(KEY_LIBRARY_SORT, null)
            ?.let { saved -> LibrarySort.entries.firstOrNull { it.name == saved } }
            ?: LibrarySort.DEFAULT
        detailSongSorts.value = readDetailSongSorts()
        localMusicFolderUri.value = prefs.getString(KEY_LOCAL_MUSIC_FOLDER_URI, "").orEmpty()
        webdavUrl.value = prefs.getString(KEY_WEBDAV_URL, "").orEmpty()
        webdavUsername.value = prefs.getString(KEY_WEBDAV_USERNAME, "").orEmpty()
        webdavPassword.value = authStore.webdavPassword.orEmpty()
        smbHost.value = prefs.getString(KEY_SMB_HOST, "").orEmpty()
        smbShare.value = prefs.getString(KEY_SMB_SHARE, "").orEmpty()
        smbBasePath.value = prefs.getString(KEY_SMB_BASE_PATH, "").orEmpty()
        smbUsername.value = prefs.getString(KEY_SMB_USERNAME, "").orEmpty()
        smbPassword.value = authStore.smbPassword.orEmpty()
        com.music.bitchord.data.smb.SmbAuth.update(
            smbHost.value,
            smbShare.value,
            smbBasePath.value,
            smbUsername.value,
            smbPassword.value,
        )
        com.music.bitchord.data.webdav.WebDavAuth.update(
            webdavUrl.value,
            webdavUsername.value,
            webdavPassword.value,
        )
        pinnedPlaylists.value = readPinnedPlaylists()
        discordToken.value = authStore.discordToken.orEmpty()
        discordUsername.value = prefs.getString(KEY_DISCORD_USERNAME, "").orEmpty()
        discordName.value = prefs.getString(KEY_DISCORD_NAME, "").orEmpty()
        discordAvatar.value = prefs.getString(KEY_DISCORD_AVATAR, "").orEmpty()
        discordRpcEnabled.value = prefs.getBoolean(KEY_DISCORD_RPC_ENABLED, true)
        discordUseDetails.value = prefs.getBoolean(KEY_DISCORD_USE_DETAILS, false)
        discordShowAudioQuality.value = prefs.getBoolean(KEY_DISCORD_SHOW_AUDIO_QUALITY, true)
        discordAdvancedMode.value = prefs.getBoolean(KEY_DISCORD_ADVANCED_MODE, false)
        discordStatus.value = prefs.getString(KEY_DISCORD_STATUS, "online").orEmpty()
        discordActivityType.value = prefs.getString(KEY_DISCORD_ACTIVITY_TYPE, "listening").orEmpty()
        discordActivityName.value = prefs.getString(KEY_DISCORD_ACTIVITY_NAME, "").orEmpty()
        discordButton1Text.value = prefs.getString(KEY_DISCORD_BUTTON_1_TEXT, "").orEmpty()
        discordButton1Visible.value = prefs.getBoolean(KEY_DISCORD_BUTTON_1_VISIBLE, true)
        discordButton2Text.value = prefs.getString(KEY_DISCORD_BUTTON_2_TEXT, "").orEmpty()
        discordButton2Visible.value = prefs.getBoolean(KEY_DISCORD_BUTTON_2_VISIBLE, true)
        discordInfoDismissed.value = prefs.getBoolean(KEY_DISCORD_INFO_DISMISSED, false)
    }

    /**
     * True the first time this is called after [currentVersionCode] rises above
     * whatever was last recorded — i.e. once per update, on the first launch
     * after it installs. A fresh install has nothing to compare against, so
     * the very first call seeds the stored value from [currentVersionCode]
     * rather than reporting an update.
     *
     * BitChord ships sideloaded (see [com.music.bitchord.data.AppUpdateChecker]),
     * so installing a new APK over the old one is the only "update" there is —
     * app data, this pref included, survives it exactly like a Play Store
     * update. Call once per process start, before anything reads a cache that
     * an update should invalidate.
     */
    fun consumeVersionUpdate(currentVersionCode: Int): Boolean {
        val last = prefs.getInt(KEY_LAST_VERSION_CODE, currentVersionCode)
        if (last != currentVersionCode) {
            prefs.edit().putInt(KEY_LAST_VERSION_CODE, currentVersionCode).apply()
        }
        return currentVersionCode > last
    }

    /**
     * A ceiling saved when there was only one applies to both connections.
     * Someone who picked Low to protect a data plan would not thank us for
     * quietly putting Wi-Fi *and* mobile back on High.
     */
    private fun migrateSingleQuality() {
        val legacy = prefs.getString(KEY_QUALITY_LEGACY, null) ?: return
        prefs.edit()
            .putString(KEY_QUALITY_WIFI, legacy)
            .putString(KEY_QUALITY_CELLULAR, legacy)
            .remove(KEY_QUALITY_LEGACY)
            .apply()
    }

    private fun readQuality(key: String): AudioQuality {
        val stored = prefs.getString(key, null) ?: return AudioQuality.LOSSLESS
        return runCatching { AudioQuality.valueOf(stored) }.getOrDefault(AudioQuality.LOSSLESS)
    }

    /**
     * Write down what the download path was already doing, before it starts
     * being asked instead.
     *
     * Download quality used to be derived rather than chosen: a lossless copy
     * was kept when `SourceResolver.requestForNow()` said Lossless, which meant
     * a download quietly turned on the lossless preference and off again with
     * it. Someone who switched that off on the Sources screen was getting AAC
     * downloads on purpose, and defaulting them to Lossless now would answer a
     * question they had already answered — with thirty-five megabytes a track.
     *
     * The ceilings are deliberately *not* consulted. They were only in that
     * derivation because there was nowhere else to say "not on mobile data",
     * and [wifiOnlyDownloads] is now where that is said.
     */
    private fun migrateDownloadQuality() {
        if (prefs.contains(KEY_QUALITY_DOWNLOAD)) return
        // Was derived from the old `losslessAudio` switch, which defaulted to
        // on; LOSSLESS is what that produced for all but the few installs that
        // had turned it off, and is the default a fresh install gets anyway.
        prefs.edit().putString(KEY_QUALITY_DOWNLOAD, DownloadQuality.LOSSLESS.name).apply()
    }

    private fun readDownloadQuality(): DownloadQuality {
        val stored = prefs.getString(KEY_QUALITY_DOWNLOAD, null) ?: return DownloadQuality.LOSSLESS
        return runCatching { DownloadQuality.valueOf(stored) }.getOrDefault(DownloadQuality.LOSSLESS)
    }

    /**
     * Track the active network so [effectiveAudioQuality] can answer without
     * touching ConnectivityManager. Stream resolution happens off the main
     * thread mid-playback; a callback keeps that lookup off the hot path and
     * lets the settings page show which ceiling is currently in force.
     */
    private fun watchConnection(context: Context) {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return
        val refresh = {
            meteredConnection.value = runCatching {
                if (manager.activeNetwork == null) null else manager.isActiveNetworkMetered
            }.getOrNull()
        }
        refresh()
        runCatching {
            manager.registerDefaultNetworkCallback(
                object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) = refresh()
                    override fun onLost(network: Network) = refresh()
                    override fun onCapabilitiesChanged(
                        network: Network,
                        capabilities: NetworkCapabilities,
                    ) = refresh()
                },
            )
        }
    }

    fun setAutoplay(value: Boolean) {
        autoplay.value = value
        prefs.edit().putBoolean(KEY_AUTOPLAY, value).apply()
    }

    fun setShuffleEnabled(value: Boolean) {
        shuffleEnabled.value = value
        prefs.edit().putBoolean(KEY_SHUFFLE_ENABLED, value).apply()
    }

    fun setRepeatMode(value: Int) {
        repeatMode.value = value
        prefs.edit().putInt(KEY_REPEAT_MODE, value).apply()
    }

    fun setAudioQualityWifi(value: AudioQuality) {
        audioQualityWifi.value = value
        prefs.edit().putString(KEY_QUALITY_WIFI, value.name).apply()
    }

    fun setAudioQualityCellular(value: AudioQuality) {
        audioQualityCellular.value = value
        prefs.edit().putString(KEY_QUALITY_CELLULAR, value.name).apply()
    }

    fun setUpgradeLengthSlackSeconds(value: Int) {
        val normalized = value.coerceIn(
            MIN_UPGRADE_LENGTH_SLACK_SECONDS,
            MAX_UPGRADE_LENGTH_SLACK_SECONDS,
        )
        upgradeLengthSlackSeconds.value = normalized
        prefs.edit().putInt(KEY_UPGRADE_LENGTH_SLACK_SECONDS, normalized).apply()
    }

    fun setDownloadQuality(value: DownloadQuality) {
        downloadQuality.value = value
        prefs.edit().putString(KEY_QUALITY_DOWNLOAD, value.name).apply()
    }

    fun setWifiOnlyDownloads(value: Boolean) {
        wifiOnlyDownloads.value = value
        prefs.edit().putBoolean(KEY_WIFI_ONLY_DOWNLOADS, value).apply()
    }

    fun setCrossfadeSeconds(value: Int) {
        crossfadeSeconds.value = value
        prefs.edit().putInt(KEY_CROSSFADE, value).apply()
    }

    fun setSmartFadeEnabled(value: Boolean) {
        if (smartFadeEnabled.value != value) {
            val previous = _autoMixArtwork.value
            _autoMixArtwork.value = previous.copy(
                skipArtworkThrough = artworkCutoff(previous.skipArtworkThrough),
                skipMiniThrough = artworkCutoff(previous.skipMiniThrough),
            )
        }
        smartFadeEnabled.value = value
        prefs.edit().putBoolean(KEY_SMART_FADE, value).apply()
    }

    fun setAutoMixArtTransition(value: Boolean) {
        val previous = _autoMixArtwork.value
        if (previous.artTransition == value) return
        _autoMixArtwork.value = previous.copy(
            artTransition = value,
            skipArtworkThrough = artworkCutoff(previous.skipArtworkThrough),
        )
        prefs.edit().putBoolean(KEY_AUTOMIX_ART_TRANSITION, value).apply()
    }

    fun setAutoMixMiniPlayerTransition(value: Boolean) {
        val previous = _autoMixArtwork.value
        if (previous.miniPlayerTransition == value) return
        _autoMixArtwork.value = previous.copy(
            miniPlayerTransition = value,
            skipMiniThrough = artworkCutoff(previous.skipMiniThrough),
        )
        prefs.edit().putBoolean(KEY_AUTOMIX_MINI_ART_TRANSITION, value).apply()
    }

    // At either edge, skip the generation already in flight. Even a rapid
    // off/on round trip cannot revive the artwork on a renderer just mounting.
    private fun artworkCutoff(previous: Long): Long =
        maxOf(previous, AutoMixVisualFeed.state.value?.generation ?: 0L)

    fun setSleepTimerFadeOut(value: Boolean) {
        sleepTimerFadeOut.value = value
        prefs.edit().putBoolean(KEY_SLEEP_TIMER_FADE_OUT, value).apply()
    }

    fun setAutomixPerformanceMode(value: AutomixPerformanceMode) {
        automixPerformanceMode.value = value
        prefs.edit().putString(KEY_AUTOMIX_PERFORMANCE_MODE, value.name).apply()
    }

    fun setSkipSilence(value: Boolean) {
        skipSilence.value = value
        prefs.edit().putBoolean(KEY_SKIP_SILENCE, value).apply()
    }

    fun setDolbyAtmos(value: Boolean) {
        dolbyAtmos.value = value
        prefs.edit().putBoolean(KEY_DOLBY_ATMOS, value).apply()
    }

    fun setDirectSourceStream(value: Boolean) {
        directSourceStream.value = value
        prefs.edit().putBoolean(KEY_DIRECT_SOURCE_STREAM, value).apply()
    }

    fun setYoutubePremiumAudio(value: Boolean) {
        youtubePremiumAudio.value = value
        prefs.edit().putBoolean(KEY_YOUTUBE_PREMIUM_AUDIO, value).apply()
        // Remembered URLs were picked under the old route; the next play asks again.
        StreamResolver.forgetResolved()
    }

    fun setSpatialAudio(value: Boolean) {
        spatialAudio.value = value
        prefs.edit().putBoolean(KEY_SPATIAL_AUDIO, value).apply()
    }

    fun setEqualizerEnabled(value: Boolean) {
        equalizerEnabled.value = value
        prefs.edit().putBoolean(KEY_EQ_ENABLED, value).apply()
    }

    fun setEqualizerMode(value: EqualizerMode) {
        equalizerMode.value = value
        prefs.edit().putString(KEY_EQ_MODE, value.name).apply()
    }

    fun setEqualizerTone(x: Int, y: Int) {
        val steps = EqLayout.TONE_STEPS
        val clampedX = x.coerceIn(-steps, steps)
        val clampedY = y.coerceIn(-steps, steps)
        equalizerToneX.value = clampedX
        equalizerToneY.value = clampedY
        prefs.edit().putInt(KEY_EQ_TONE_X, clampedX).putInt(KEY_EQ_TONE_Y, clampedY).apply()
    }

    fun setEqualizerFocused(value: Boolean) {
        equalizerFocused.value = value
        prefs.edit().putBoolean(KEY_EQ_FOCUSED, value).apply()
    }

    fun setEqualizerBalance(value: Float) {
        val clamped = value.coerceIn(-1f, 1f)
        equalizerBalance.value = clamped
        prefs.edit().putFloat(KEY_EQ_BALANCE, clamped).apply()
    }

    /**
     * Writes the manual tab's seven gains, and renames the preset row to suit.
     *
     * Stored as text rather than seven keys of their own so that a backup
     * carries them: [exportPrefs] copies the preference file as it stands, and
     * one string is one thing to keep in step rather than seven.
     */
    fun setEqualizerBands(values: List<Float>) {
        val clamped = List(EqLayout.MANUAL_COUNT) {
            values.getOrElse(it) { 0f }.coerceIn(-EqLayout.MANUAL_RANGE_DB, EqLayout.MANUAL_RANGE_DB)
        }
        equalizerBands.value = clamped
        equalizerPreset.value = EqualizerPreset.matching(clamped)
        prefs.edit().putString(KEY_EQ_BANDS, clamped.joinToString(",")).apply()
    }

    /** Applies a preset's curve. [EqualizerPreset.CUSTOM] carries none, so it does nothing. */
    fun setEqualizerPreset(preset: EqualizerPreset) {
        if (preset == EqualizerPreset.CUSTOM) return
        setEqualizerBands(preset.bands)
    }

    private fun readEqualizerBands(): List<Float> {
        val stored = prefs.getString(KEY_EQ_BANDS, null)
            ?.split(",")
            ?.mapNotNull { it.trim().toFloatOrNull() }
            .orEmpty()
        // Padded rather than rejected: a backup written by a build with a
        // different number of bands should restore the ones it does have.
        return List(EqLayout.MANUAL_COUNT) {
            stored.getOrElse(it) { 0f }.coerceIn(-EqLayout.MANUAL_RANGE_DB, EqLayout.MANUAL_RANGE_DB)
        }
    }

    fun setPlaybackSpeed(value: Float) {
        playbackSpeed.value = value
        prefs.edit().putFloat(KEY_SPEED, value).apply()
    }

    fun setShowNerdStats(value: Boolean) {
        showNerdStats.value = value
        prefs.edit().putBoolean(KEY_NERD_STATS, value).apply()
    }

    fun setShowBestPart(value: Boolean) {
        showBestPart.value = value
        prefs.edit().putBoolean(KEY_BEST_PART, value).apply()
    }

    fun setShowListenTogetherButton(value: Boolean) {
        showListenTogetherButton.value = value
        prefs.edit().putBoolean(KEY_LISTEN_TOGETHER_BUTTON, value).apply()
    }

    fun setThemeMode(value: ThemeMode) {
        themeMode.value = value
        prefs.edit().putString(KEY_THEME, value.name).apply()
    }

    fun setAppFont(value: AppFont) {
        appFont.value = value
        prefs.edit().putString(KEY_APP_FONT, value.name).apply()
    }

    fun setReduceAnimation(value: Boolean) {
        reduceAnimation.value = value
        if (value) highPerformanceMode.value = false
        val editor = prefs.edit().putBoolean(KEY_REDUCE_ANIMATION, value)
        if (value) editor.putBoolean(KEY_HIGH_PERFORMANCE_MODE, false)
        editor.apply()
    }

    fun setOnboardingComplete() {
        onboardingComplete.value = true
        prefs.edit().putBoolean(KEY_ONBOARDING_COMPLETE, true).apply()
    }

    fun setStopOnTaskRemoved(value: Boolean) {
        stopOnTaskRemoved.value = value
        prefs.edit().putBoolean(KEY_STOP_ON_TASK_REMOVED, value).apply()
    }

    fun setIndependentVolume(value: Boolean) {
        independentVolume.value = value
        prefs.edit().putBoolean(KEY_INDEPENDENT_VOLUME, value).apply()
    }

    fun setAppVolume(value: Float) {
        appVolume.value = value.coerceIn(0f, 1f)
        prefs.edit().putFloat(KEY_APP_VOLUME, appVolume.value).apply()
    }

    fun setHideVolumeBar(value: Boolean) {
        hideVolumeBar.value = value
        prefs.edit().putBoolean(KEY_HIDE_VOLUME_BAR, value).apply()
    }

    fun setHideStatusBarInPlayer(value: Boolean) {
        hideStatusBarInPlayer.value = value
        prefs.edit().putBoolean(KEY_HIDE_STATUS_BAR_IN_PLAYER, value).apply()
    }

    fun setHideSongStatus(value: Boolean) {
        hideSongStatus.value = value
        prefs.edit().putBoolean(KEY_HIDE_SONG_STATUS, value).apply()
    }

    fun setHideLyricsPreview(value: Boolean) {
        hideLyricsPreview.value = value
        prefs.edit().putBoolean(KEY_HIDE_LYRICS_PREVIEW, value).apply()
    }

    fun setLyricsCardLogo(value: Boolean) {
        lyricsCardLogo.value = value
        prefs.edit().putBoolean(KEY_LYRICS_CARD_LOGO, value).apply()
    }

    fun setShowQueueHistory(value: Boolean) {
        showQueueHistory.value = value
        prefs.edit().putBoolean(KEY_SHOW_QUEUE_HISTORY, value).apply()
    }

    fun setSwipeToPlayNext(value: Boolean) {
        swipeToPlayNext.value = value
        prefs.edit().putBoolean(KEY_SWIPE_TO_PLAY_NEXT, value).apply()
    }

    fun setDontRepeatSuggestions(value: Boolean) {
        dontRepeatSuggestions.value = value
        prefs.edit().putBoolean(KEY_DONT_REPEAT_SUGGESTIONS, value).apply()
    }

    fun setPreferMusicOnly(value: Boolean) {
        preferMusicOnly.value = value
        prefs.edit().putBoolean(KEY_PREFER_MUSIC_ONLY, value).apply()
    }

    fun setHideRecents(value: Boolean) {
        hideRecents.value = value
        prefs.edit().putBoolean(KEY_HIDE_RECENTS, value).apply()
    }

    fun setHideHomeVideos(value: Boolean) {
        hideHomeVideos.value = value
        prefs.edit().putBoolean(KEY_HIDE_HOME_VIDEOS, value).apply()
    }

    fun setHideTopPicks(value: Boolean) {
        hideTopPicks.value = value
        prefs.edit().putBoolean(KEY_HIDE_TOP_PICKS, value).apply()
    }

    fun setHideHomeMoods(value: Boolean) {
        hideHomeMoods.value = value
        prefs.edit().putBoolean(KEY_HIDE_HOME_MOODS, value).apply()
    }

    fun setSquareVideoThumbnails(value: Boolean) {
        squareVideoThumbnails.value = value
        VideoThumbnails.square = value
        prefs.edit().putBoolean(KEY_SQUARE_VIDEO_THUMBNAILS, value).apply()
    }

    fun setSmartVersionAlignment(value: Boolean) {
        smartVersionAlignment.value = value
        prefs.edit().putBoolean(KEY_SMART_VERSION_ALIGNMENT, value).apply()
    }

    fun setDisableBlendEffects(value: Boolean) {
        disableBlendEffects.value = value
        prefs.edit().putBoolean(KEY_DISABLE_BLEND_EFFECTS, value).apply()
    }

    fun setReduceDynamicBlur(value: Boolean) {
        reduceDynamicBlur.value = value
        if (value) highPerformanceMode.value = false
        val editor = prefs.edit().putBoolean(KEY_REDUCE_BLUR, value)
        if (value) editor.putBoolean(KEY_HIGH_PERFORMANCE_MODE, false)
        editor.apply()
    }

    fun setLiquidGlass(value: Boolean) {
        liquidGlass.value = value
        prefs.edit().putBoolean(KEY_LIQUID_GLASS, value).apply()
    }

    fun setGlassPerformance(value: Boolean) {
        glassPerformance.value = value
        prefs.edit().putBoolean(KEY_GLASS_PERFORMANCE, value).apply()
    }

    fun setProgressiveBlur(value: Boolean) {
        progressiveBlur.value = value
        prefs.edit().putBoolean(KEY_PROGRESSIVE_BLUR, value).apply()
    }

    fun setHighPerformanceMode(value: Boolean) {
        highPerformanceMode.value = value
        if (value) {
            reduceAnimation.value = false
            reduceDynamicBlur.value = false
        }
        val editor = prefs.edit().putBoolean(KEY_HIGH_PERFORMANCE_MODE, value)
        if (value) {
            editor.putBoolean(KEY_REDUCE_ANIMATION, false)
            editor.putBoolean(KEY_REDUCE_BLUR, false)
        }
        editor.apply()
    }

    fun setPerformanceRefreshRate(value: Int) {
        val normalized = normalizePerformanceRefreshRate(value)
        performanceRefreshRate.value = normalized
        prefs.edit().putInt(KEY_PERFORMANCE_REFRESH_RATE, normalized).apply()
    }

    fun setLyricsBlur(value: Boolean) {
        lyricsBlur.value = value
        prefs.edit().putBoolean(KEY_LYRICS_BLUR, value).apply()
    }

    fun setLyricsOffsetMs(value: Int) {
        val normalized = value.coerceIn(MIN_LYRICS_OFFSET_MS, MAX_LYRICS_OFFSET_MS)
        if (lyricsOffsetMs.value == normalized) return
        lyricsOffsetMs.value = normalized
        prefs.edit().putInt(KEY_LYRICS_OFFSET_MS, normalized).apply()
    }

    /** Blank restores "follow the app language"; see [translationLanguage]. */
    fun setTranslationLanguage(value: String) {
        translationLanguage.value = value
        prefs.edit().putString(KEY_TRANSLATION_LANGUAGE, value).apply()
    }

    fun setWelcomeGuideState(value: Int) {
        welcomeGuideState.value = value
        prefs.edit().putInt(KEY_WELCOME_GUIDE_STATE, value).apply()
    }

    fun setAutoClaudeTranslation(value: Boolean) {
        autoClaudeTranslation.value = value
        prefs.edit().putBoolean(KEY_AUTO_CLAUDE_TRANSLATION, value).apply()
    }

    fun setClaudeTranslation(value: Boolean) {
        claudeTranslation.value = value
        prefs.edit().putBoolean(KEY_CLAUDE_TRANSLATION, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeEnabled = value
    }

    fun setClaudeApiKey(value: String) {
        val normalized = value.trim()
        claudeApiKey.value = normalized
        secrets.edit().putString(KEY_CLAUDE_API_KEY, normalized).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeApiKey = normalized
    }

    fun setClaudeModel(value: String) {
        claudeModel.value = value
        prefs.edit().putString(KEY_CLAUDE_MODEL, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeModel = value
    }

    fun setClaudeSpeech(value: String) {
        claudeSpeech.value = value
        prefs.edit().putString(KEY_CLAUDE_SPEECH, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.translationSpeech = value
    }

    fun setClaudeMode(value: String) {
        claudeMode.value = value
        prefs.edit().putString(KEY_CLAUDE_MODE, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.translationMode = value
    }

    fun setClaudeMonthlyCap(value: Double) {
        claudeMonthlyCap.value = value
        prefs.edit().putFloat(KEY_CLAUDE_MONTHLY_CAP, value.toFloat()).apply()
    }

    fun setMoneyDisplay(value: String) {
        moneyDisplay.value = value
        prefs.edit().putString(KEY_MONEY_DISPLAY, value).apply()
    }

    /** False, and nothing saved, for a rate outside [MIN_KRW_PER_USD]..[MAX_KRW_PER_USD]. */
    fun setKrwPerUsd(value: Int): Boolean {
        if (value !in MIN_KRW_PER_USD..MAX_KRW_PER_USD) return false
        krwPerUsd.value = value
        prefs.edit().putInt(KEY_KRW_PER_USD, value).apply()
        recomputeKrwRate()
        return true
    }

    fun setKrwRateMode(value: String) {
        krwRateMode.value = value
        prefs.edit().putString(KEY_KRW_RATE_MODE, value).apply()
        recomputeKrwRate()
    }

    fun setKrwRateSource(value: String) {
        krwRateSource.value = value
        prefs.edit().putString(KEY_KRW_RATE_SOURCE, value).apply()
    }

    fun setEximApiKey(value: String) {
        val key = value.trim()
        eximApiKey.value = key
        secrets.edit().putString(KEY_EXIM_API_KEY, key).apply()
    }

    fun setCardFeePercent(value: Double) {
        cardFeePercent.value = value.coerceIn(0.0, 5.0)
        prefs.edit().putFloat(KEY_CARD_FEE_PERCENT, cardFeePercent.value.toFloat()).apply()
        recomputeKrwRate()
    }

    /** A rate just fetched; ignored when it is out of the sane range. */
    fun setFetchedRate(rate: FetchedRate) {
        if (rate.krw !in MIN_KRW_PER_USD.toDouble()..MAX_KRW_PER_USD.toDouble()) return
        fetchedRate.value = rate
        prefs.edit().putString(KEY_FETCHED_RATE, "${rate.krw}|${rate.date}|${rate.source}|${rate.at}").apply()
        recomputeKrwRate()
    }

    fun setClaudeCapWarnPercent(value: Int) {
        claudeCapWarnPercent.value = value
        prefs.edit().putInt(KEY_CLAUDE_CAP_WARN, value).apply()
    }

    fun setClaudeDailyCap(value: Double) {
        claudeDailyCap.value = value
        prefs.edit().putFloat(KEY_CLAUDE_DAILY_CAP, value.toFloat()).apply()
    }

    fun setTranslateAheadChunk(value: Int) {
        translateAheadChunk.value = value
        prefs.edit().putInt(KEY_TRANSLATE_AHEAD_CHUNK, value).apply()
    }

    /** Today's spending on answers asked for as needed, in dollars: zero once the day has turned. */
    fun claudeSpentToday(): Double {
        val today = claudeToday.value
        return if (today.day == currentDay()) today.usd else 0.0
    }

    private fun claudeOverDailyBudget(): Boolean {
        val cap = claudeDailyCap.value
        return cap > 0.0 && claudeSpentToday() >= cap
    }

    /** This month's estimated Claude spending, in dollars: zero once the month has turned. */
    fun claudeSpentThisMonth(): Double {
        val usage = claudeUsage.value
        return if (usage.month == currentMonth()) usage.estimatedUsd() else 0.0
    }

    private fun claudeOverBudget(): Boolean {
        val left = claudeBudgetLeft() ?: return false
        return left <= 0.0
    }

    /**
     * What is left of this month's limit, in dollars, with the batches still
     * out held back at what they are expected to cost; null with no limit.
     */
    fun claudeBudgetLeft(): Double? {
        val cap = claudeMonthlyCap.value
        if (cap <= 0.0) return null
        val pending = runCatching { com.music.bitchord.download.TranslateAhead.pendingUsd() }.getOrDefault(0.0)
        return (cap - claudeSpentThisMonth() - pending).coerceAtLeast(0.0)
    }

    fun setClaudeSonnetStandIn(value: Boolean) {
        claudeSonnetStandIn.value = value
        prefs.edit().putBoolean(KEY_CLAUDE_SONNET_STAND_IN, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.sonnetStandInEnabled = value
    }

    fun setPronunciationMode(value: String) {
        pronunciationMode.value = value
        prefs.edit().putString(KEY_PRONUNCIATION_MODE, value).apply()
        claudeReading.value = value == PRONOUNCE_CLAUDE
        com.music.bitchord.data.lyrics.LyricsTranslation.claudeReadingEnabled = claudeReading.value
    }

    /** Control characters out, at most [MAX_INSTRUCTIONS_CHARS]. */
    fun setClaudeInstructions(value: String) {
        val clean = value.filter { it == '\n' || !it.isISOControl() }.trim().take(MAX_INSTRUCTIONS_CHARS)
        claudeInstructions.value = clean
        prefs.edit().putString(KEY_CLAUDE_INSTRUCTIONS, clean).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.listenerInstructions = clean
    }

    fun setSongBackground(value: Boolean) {
        songBackground.value = value
        com.music.bitchord.data.lyrics.SongBackgrounds.enabled = value
        prefs.edit().putBoolean(KEY_SONG_BACKGROUND, value).apply()
    }

    fun setBetaUpdates(value: Boolean) {
        betaUpdates.value = value
        prefs.edit().putBoolean(KEY_BETA_UPDATES, value).apply()
    }

    fun setQueueTidyAuto(value: Boolean) {
        queueTidyAuto.value = value
        prefs.edit().putBoolean(KEY_QUEUE_TIDY_AUTO, value).apply()
    }

    fun setSpotifyClaudeMatch(value: Boolean) {
        spotifyClaudeMatch.value = value
        prefs.edit().putBoolean(KEY_SPOTIFY_CLAUDE_MATCH, value).apply()
    }

    fun setWhatsNewSeen(version: String) {
        whatsNewSeen.value = version
        prefs.edit().putString(KEY_WHATS_NEW_SEEN, version).apply()
    }

    fun setWhatsNewNever(value: Boolean) {
        whatsNewNever.value = value
        prefs.edit().putBoolean(KEY_WHATS_NEW_NEVER, value).apply()
    }

    fun markLyricsHintSeen(key: String) {
        val seen = lyricsHintsSeen.value + key
        if (seen == lyricsHintsSeen.value) return
        lyricsHintsSeen.value = seen
        prefs.edit().putStringSet(KEY_LYRICS_HINTS_SEEN, seen).apply()
    }

    /** Settings › 기타 › 버튼 안내 다시 보기: every hint shows once more. */
    fun resetLyricsHints() {
        lyricsHintsSeen.value = emptySet()
        prefs.edit().remove(KEY_LYRICS_HINTS_SEEN).apply()
    }

    fun setFuriganaHangul(value: Boolean) {
        furiganaHangul.value = value
        prefs.edit().putBoolean(KEY_FURIGANA_HANGUL, value).apply()
    }

    fun setRadioFreshDays(value: Int) {
        val days = value.takeIf { it in RADIO_FRESH_DAY_CHOICES } ?: 0
        radioFreshDays.value = days
        prefs.edit().putInt(KEY_RADIO_FRESH_DAYS, days).apply()
    }

    fun setRadioFreshDrop(value: Boolean) {
        radioFreshDrop.value = value
        prefs.edit().putBoolean(KEY_RADIO_FRESH_DROP, value).apply()
    }

    fun setBluetoothLyrics(value: Boolean) {
        bluetoothLyrics.value = value
        prefs.edit().putBoolean(KEY_BLUETOOTH_LYRICS, value).apply()
    }

    fun setBluetoothLyricsEarphones(value: Boolean) {
        bluetoothLyricsEarphones.value = value
        prefs.edit().putBoolean(KEY_BLUETOOTH_LYRICS_EARPHONES, value).apply()
    }

    fun setBluetoothLyricsShow(value: Int) {
        val show = value.coerceIn(BLUETOOTH_LYRICS_ORIGINAL, BLUETOOTH_LYRICS_TRANSLATION_OR_ORIGINAL)
        bluetoothLyricsShow.value = show
        prefs.edit().putInt(KEY_BLUETOOTH_LYRICS_SHOW, show).apply()
    }

    fun setSongBackgroundSonnet(value: Boolean) {
        songBackgroundSonnet.value = value
        com.music.bitchord.data.lyrics.SongBackgrounds.researchModel = researchModelFor(value)
        prefs.edit().putBoolean(KEY_SONG_BACKGROUND_SONNET, value).apply()
    }

    private fun researchModelFor(sonnet: Boolean) =
        if (sonnet) com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_SONNET else com.music.bitchord.data.lyrics.LyricsTranslation.CLAUDE_HAIKU

    fun setSongBackgroundWiden(value: Boolean) {
        songBackgroundWiden.value = value
        com.music.bitchord.data.lyrics.SongBackgrounds.widenWhenMissing = value
        prefs.edit().putBoolean(KEY_SONG_BACKGROUND_WIDEN, value).apply()
    }

    fun setClaudeInstructionsForMeaning(value: Boolean) {
        claudeInstructionsForMeaning.value = value
        prefs.edit().putBoolean(KEY_CLAUDE_INSTRUCTIONS_MEANING, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.listenerInstructionsForMeaning = value
    }

    /** The old on/off for Claude's reading: on is [PRONOUNCE_CLAUDE], off the free reading. */
    fun setClaudeReading(value: Boolean) {
        prefs.edit().putBoolean(KEY_CLAUDE_READING, value).apply()
        setPronunciationMode(if (value) PRONOUNCE_CLAUDE else PRONOUNCE_FREE)
    }

    fun setFloatingLyrics(value: Boolean) {
        floatingLyrics.value = value
        prefs.edit().putBoolean(KEY_FLOATING_LYRICS, value).apply()
    }

    fun setFloatingLyricsLocked(value: Boolean) {
        floatingLyricsLocked.value = value
        prefs.edit().putBoolean(KEY_FLOATING_LYRICS_LOCKED, value).apply()
    }

    fun setFloatingLyricsSize(value: String) {
        floatingLyricsSize.value = value
        prefs.edit().putString(KEY_FLOATING_LYRICS_SIZE, value).apply()
    }

    fun setFloatingLyricsOpacity(value: Int) {
        floatingLyricsOpacity.value = value
        prefs.edit().putInt(KEY_FLOATING_LYRICS_OPACITY, value).apply()
    }

    fun setFloatingLyricsShow(value: String) {
        floatingLyricsShow.value = value
        prefs.edit().putString(KEY_FLOATING_LYRICS_SHOW, value).apply()
    }

    fun setFloatingLyricsPinned(value: Boolean) {
        floatingLyricsPinned.value = value
        prefs.edit().putBoolean(KEY_FLOATING_LYRICS_PINNED, value).apply()
    }

    fun setFloatingLyricsNextLine(value: Boolean) {
        floatingLyricsNextLine.value = value
        prefs.edit().putBoolean(KEY_FLOATING_LYRICS_NEXT_LINE, value).apply()
    }

    fun setFloatingLyricsEdge(value: String) {
        floatingLyricsEdge.value = value
        prefs.edit().putString(KEY_FLOATING_LYRICS_EDGE, value).apply()
    }

    fun setFloatingLyricsTranslationColor(value: String) {
        floatingLyricsTranslationColor.value = value
        prefs.edit().putString(KEY_FLOATING_LYRICS_COLOR, value).apply()
    }

    fun setFloatingLyricsOffsetMs(value: Int) {
        val clamped = value.coerceIn(-FLOATING_OFFSET_LIMIT_MS, FLOATING_OFFSET_LIMIT_MS)
        floatingLyricsOffsetMs.value = clamped
        prefs.edit().putInt(KEY_FLOATING_LYRICS_OFFSET, clamped).apply()
    }

    fun setTranslateAheadIntro(value: Boolean) {
        translateAheadIntro.value = value
        prefs.edit().putBoolean(KEY_TRANSLATE_AHEAD_INTRO, value).apply()
    }

    /** Remembers what translating ahead was last asked with, for the next time and for when the intro is off. */
    fun setTranslateAheadFurigana(value: Boolean) {
        translateAheadFurigana.value = value
        prefs.edit().putBoolean(KEY_TRANSLATE_AHEAD_FURIGANA, value).apply()
    }

    fun setTranslateAheadChoice(model: String, reading: Boolean) {
        translateAheadModel.value = model
        translateAheadReading.value = reading
        prefs.edit()
            .putString(KEY_TRANSLATE_AHEAD_MODEL, model)
            .putBoolean(KEY_TRANSLATE_AHEAD_READING, reading)
            .apply()
    }

    /** Called from the network thread with every Claude answer's token counts. */
    @Synchronized
    private fun recordClaudeUsage(model: String, inputTokens: Long, outputTokens: Long) {
        var usage = claudeUsage.value
        val month = currentMonth()
        if (usage.month != month) {
            // A new month: this month's figure becomes last month's, tallies start over.
            if (!usage.isEmpty) {
                val past = MonthUsage(usage.month, usage.inputByModel, usage.outputByModel)
                val history = (listOf(past) + claudeUsageHistory.value.filter { it.month != usage.month }).take(USAGE_MONTHS_KEPT)
                claudeUsageHistory.value = history
                prefs.edit().putString(KEY_CLAUDE_USAGE_HISTORY, writeUsageHistory(history)).apply()
            }
            usage = ClaudeUsage(month = month, previousMonthUsd = usage.estimatedUsd().takeIf { !usage.isEmpty })
        }
        usage = usage.copy(
            inputByModel = usage.inputByModel + (model to (usage.inputByModel[model] ?: 0L) + inputTokens),
            outputByModel = usage.outputByModel + (model to (usage.outputByModel[model] ?: 0L) + outputTokens),
        )
        claudeUsage.value = usage
        val edit = prefs.edit().putString(KEY_CLAUDE_USAGE, writeClaudeUsage(usage))
        // A batch's tokens are left out of the day: the daily limit is for what is asked as it is needed.
        if (!model.endsWith(com.music.bitchord.data.lyrics.LyricsTranslation.BATCH_MODEL_SUFFIX)) {
            val (inPrice, outPrice) = claudePricePerMillion(model)
            val cost = inputTokens * inPrice / 1_000_000.0 + outputTokens * outPrice / 1_000_000.0
            val day = currentDay()
            val before = claudeToday.value.takeIf { it.day == day }?.usd ?: 0.0
            val today = DayUsage(day, before + cost)
            claudeToday.value = today
            edit.putString(KEY_CLAUDE_TODAY, today.day + "|" + today.usd)
        }
        edit.apply()
    }

    /** Clears this month's tallies, and — when [everything] — the months before it as well. */
    @Synchronized
    fun resetClaudeUsage(everything: Boolean = false) {
        val usage = ClaudeUsage(previousMonthUsd = if (everything) null else claudeUsage.value.previousMonthUsd)
        claudeUsage.value = usage
        claudeToday.value = DayUsage()
        val edit = prefs.edit().putString(KEY_CLAUDE_USAGE, writeClaudeUsage(usage)).remove(KEY_CLAUDE_TODAY)
        if (everything) {
            claudeUsageHistory.value = emptyList()
            edit.putString(KEY_CLAUDE_USAGE_HISTORY, "")
        }
        edit.apply()
    }

    /** One month a line: "2026-10|<total, for a month known only by it>|model=in,out;…". */
    private fun writeUsageHistory(history: List<MonthUsage>): String = history.joinToString("\n") { month ->
        month.month + "|" + month.usdOnly?.toString().orEmpty() + "|" +
            month.inputByModel.keys.union(month.outputByModel.keys).joinToString(";") { model ->
                "$model=${month.inputByModel[model] ?: 0L},${month.outputByModel[model] ?: 0L}"
            }
    }

    private fun readUsageHistory(): List<MonthUsage> {
        val raw = prefs.getString(KEY_CLAUDE_USAGE_HISTORY, null)
        if (raw == null) {
            // Before months were kept, only last month's total was: it starts the history.
            val usage = claudeUsage.value
            val previous = usage.previousMonthUsd ?: return emptyList()
            val month = runCatching { java.time.YearMonth.parse(usage.month).minusMonths(1).toString() }.getOrNull()
                ?: return emptyList()
            return listOf(MonthUsage(month, usdOnly = previous))
        }
        return raw.split('\n').filter { it.isNotBlank() }.mapNotNull { line ->
            runCatching {
                val (month, total, models) = line.split('|', limit = 3)
                val inputs = mutableMapOf<String, Long>()
                val outputs = mutableMapOf<String, Long>()
                models.split(';').filter { it.isNotBlank() }.forEach { part ->
                    val (model, counts) = part.split('=', limit = 2)
                    val (input, output) = counts.split(',', limit = 2)
                    inputs[model] = input.toLong()
                    outputs[model] = output.toLong()
                }
                MonthUsage(month, inputs, outputs, total.toDoubleOrNull())
            }.getOrNull()
        }.take(USAGE_MONTHS_KEPT)
    }

    fun setKeepClaudeTranslations(value: Boolean) {
        keepClaudeTranslations.value = value
        prefs.edit().putBoolean(KEY_KEEP_CLAUDE_TRANSLATIONS, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.keepClaudeAlways = value
    }

    fun setDownloadTranslationsBatch(value: Boolean) {
        downloadTranslationsBatch.value = value
        prefs.edit().putBoolean(KEY_DOWNLOAD_TRANSLATIONS_BATCH, value).apply()
    }

    fun setAheadWatchHours(value: Int) {
        aheadWatchHours.value = value
        prefs.edit().putInt(KEY_AHEAD_WATCH_HOURS, value).apply()
    }

    fun setKeptStoreLimitMb(value: Int) {
        keptStoreLimitMb.value = value
        prefs.edit().putInt(KEY_KEPT_STORE_LIMIT_MB, value).apply()
        com.music.bitchord.data.lyrics.LyricsTranslation.keptLimitBytes = value * 1024L * 1024L
    }

    /** "2026-11|0.0123|claude-haiku-5-5=1200,340;claude-sonnet-5-5=0,0" */
    private fun writeClaudeUsage(usage: ClaudeUsage): String = buildString {
        append(usage.month).append('|').append(usage.previousMonthUsd?.toString().orEmpty()).append('|')
        append(
            usage.inputByModel.keys.union(usage.outputByModel.keys).joinToString(";") { model ->
                "$model=${usage.inputByModel[model] ?: 0L},${usage.outputByModel[model] ?: 0L}"
            },
        )
    }

    private fun readClaudeUsage(): ClaudeUsage {
        val raw = prefs.getString(KEY_CLAUDE_USAGE, null) ?: return ClaudeUsage()
        return runCatching {
            val (month, previous, models) = raw.split('|', limit = 3)
            val inputs = mutableMapOf<String, Long>()
            val outputs = mutableMapOf<String, Long>()
            models.split(';').filter { it.isNotBlank() }.forEach { part ->
                val (model, counts) = part.split('=', limit = 2)
                val (input, output) = counts.split(',', limit = 2)
                inputs[model] = input.toLong()
                outputs[model] = output.toLong()
            }
            ClaudeUsage(month, inputs, outputs, previous.toDoubleOrNull())
        }.getOrDefault(ClaudeUsage())
    }

    fun setResumeOnHeadphones(value: Boolean) {
        resumeOnHeadphones.value = value
        prefs.edit().putBoolean(KEY_RESUME_ON_HEADPHONES, value).apply()
    }

    fun setKeepDownloadTranslations(value: Boolean) {
        keepDownloadTranslations.value = value
        prefs.edit().putBoolean(KEY_KEEP_DOWNLOAD_TRANSLATIONS, value).apply()
    }

    fun setWaveformPlayed(value: Boolean) {
        waveformPlayed.value = value
        prefs.edit().putBoolean(KEY_WAVEFORM_PLAYED, value).apply()
    }

    fun setAheadLiveUpdates(value: Boolean) {
        aheadLiveUpdates.value = value
        prefs.edit().putBoolean(KEY_AHEAD_LIVE_UPDATES, value).apply()
    }

    fun setLyricsSubLineSize(value: Int) {
        val size = value.coerceIn(0, 2)
        lyricsSubLineSize.value = size
        prefs.edit().putInt(KEY_LYRICS_SUB_SIZE, size).apply()
    }

    fun setWaveformSeekBar(value: Boolean) {
        waveformSeekBar.value = value
        prefs.edit().putBoolean(KEY_WAVEFORM_SEEK_BAR, value).apply()
    }

    fun setLockScreenLyrics(value: Boolean) {
        lockScreenLyrics.value = value
        prefs.edit().putBoolean(KEY_LOCK_SCREEN_LYRICS, value).apply()
    }

    fun setSyncedLyrics(value: Boolean) {
        syncedLyrics.value = value
        prefs.edit().putBoolean(KEY_SYNCED_LYRICS, value).apply()
    }

    fun setLyricsSources(value: Set<LyricsSource>) {
        lyricsSources.value = value
        prefs.edit()
            .putString(KEY_LYRICS_SOURCES, value.joinToString(",") { it.name })
            // Everything that was on the list this choice was made from, so a
            // later build can tell a source the user turned off from one they
            // have never been shown. See [readLyricsSources].
            .putString(KEY_LYRICS_SOURCES_SEEN, LyricsSource.offered.joinToString(",") { it.name })
            .apply()
    }

    /**
     * Stored as a joined list of names rather than a string set: a name that
     * no longer exists — a source dropped in a later build — has to fall out
     * quietly, and the default when nothing has been saved is "all of them",
     * which a missing key and an empty set would otherwise be unable to tell
     * apart.
     *
     * A source *added* by an upgrade is enabled rather than left out. Absence
     * from a saved list is a decision only about the sources that list was
     * chosen from; a new one was never on it, so its absence says nothing, and
     * treating it as "off" would ship a source nobody could discover without
     * first going and looking for it. [KEY_LYRICS_SOURCES_SEEN] is what makes
     * the two cases distinguishable — before it existed, [LEGACY_SOURCES]
     * stands in as the list of everything there was to have an opinion about.
     */
    private fun readLyricsSources(): Set<LyricsSource> {
        val stored = prefs.getString(KEY_LYRICS_SOURCES, null)
            ?: return LyricsSource.offered.toSet()
        val chosen = stored.split(",").toSources()
        val seen = prefs.getString(KEY_LYRICS_SOURCES_SEEN, null)
            ?.split(",")?.toSources()
            ?: LEGACY_SOURCES
        return (chosen + LyricsSource.entries.filter { it !in seen }).filterNot { it.hidden }.toSet()
    }

    private fun List<String>.toSources(): Set<LyricsSource> =
        mapNotNull { name -> LyricsSource.entries.firstOrNull { it.name == name } }.toSet()

    /**
     * The sources that existed before [KEY_LYRICS_SOURCES_SEEN] was written.
     * Fixed forever: it describes what an old build could have saved, so it
     * does not grow when [LyricsSource] does.
     */
    private val LEGACY_SOURCES = setOf(
        LyricsSource.LYRICS_PLUS,
        LyricsSource.BETTER_LYRICS,
        LyricsSource.SIMP_MUSIC,
        LyricsSource.KUGOU,
        LyricsSource.LRCLIB,
        LyricsSource.GENIUS,
    )

    fun setLyricsSourceOrder(value: List<LyricsSource>) {
        lyricsSourceOrder.value = value
        prefs.edit().putString(KEY_LYRICS_SOURCE_ORDER, value.joinToString(",") { it.name }).apply()
    }

    /**
     * A named source dropped from the stored order — an upgrade removed or
     * hid it since it was saved — falls out on read; one added since slots in
     * after its declared neighbour (see [LyricsSource.ordered]), so a fresh
     * install and an upgraded one agree on where a new source lands until the
     * user says otherwise.
     */
    private fun readLyricsSourceOrder(): List<LyricsSource> {
        val stored = prefs.getString(KEY_LYRICS_SOURCE_ORDER, null)
            ?: return LyricsSource.offered
        val saved = stored.split(",")
            .mapNotNull { name -> LyricsSource.entries.firstOrNull { it.name == name } }
        return LyricsSource.ordered(saved)
    }

    fun setPrioritizeSyllableSync(value: Boolean) {
        prioritizeSyllableSync.value = value
        prefs.edit().putBoolean(KEY_PRIORITIZE_SYLLABLE_SYNC, value).apply()
    }

    /**
     * Puts the source list, its order and [prioritizeSyllableSync] back the
     * way a fresh install finds them. [syncedLyrics] itself is left alone —
     * this is "start over on *which* lyrics", not "turn lyrics off".
     */
    fun resetLyricsSourceSettings() {
        setLyricsSources(LyricsSource.offered.toSet())
        setLyricsSourceOrder(LyricsSource.offered)
        setPrioritizeSyllableSync(false)
    }

    fun setAnimatedCanvas(value: Boolean) {
        animatedCanvas.value = value
        prefs.edit().putBoolean(KEY_ANIMATED_CANVAS, value).apply()
    }

    fun setCanvasOverCellular(value: Boolean) {
        canvasOverCellular.value = value
        prefs.edit().putBoolean(KEY_CANVAS_OVER_CELLULAR, value).apply()
    }

    fun setDisableSpotifyCanvas(value: Boolean) {
        disableSpotifyCanvas.value = value
        updateEffectiveSpotifyCanvasSettings()
        prefs.edit().putBoolean(KEY_DISABLE_SPOTIFY_CANVAS, value).apply()
    }

    fun setSpotifyCanvasAutoHide(value: Boolean) {
        spotifyCanvasAutoHide.value = value
        updateEffectiveSpotifyCanvasSettings()
        prefs.edit().putBoolean(KEY_SPOTIFY_CANVAS_AUTO_HIDE, value).apply()
    }

    fun setPrioritizeSpotifyCanvas(value: Boolean) {
        prioritizeSpotifyCanvas.value = value
        updateEffectiveSpotifyCanvasSettings()
        prefs.edit().putBoolean(KEY_PRIORITIZE_SPOTIFY_CANVAS, value).apply()
    }

    fun setSignatureApiEnabled(value: Boolean) {
        signatureApiEnabled.value = value
        prefs.edit().putBoolean(KEY_SIGNATURE_API_ENABLED, value).apply()
    }

    /** Normalizes (trim + strip trailing slash); blank forgets the provider. */
    fun setSignatureApiUrl(value: String) {
        val normalized = normalizeSignatureApiUrl(value)
        signatureApiUrl.value = normalized
        prefs.edit().putString(KEY_SIGNATURE_API_URL, normalized).apply()
    }

    fun setFullBleedArtwork(value: Boolean) {
        fullBleedArtwork.value = value
        prefs.edit().putBoolean(KEY_FULL_BLEED_ARTWORK, value).apply()
    }

    fun setFullBleedDetailArtwork(value: Boolean) {
        fullBleedDetailArtwork.value = value
        prefs.edit().putBoolean(KEY_FULL_BLEED_DETAIL_ARTWORK, value).apply()
    }

    fun setShowTotalDuration(value: Boolean) {
        showTotalDuration.value = value
        prefs.edit().putBoolean(KEY_SHOW_TOTAL_DURATION, value).apply()
    }

    fun setPlayerTheme(value: PlayerTheme) {
        playerTheme.value = value
        prefs.edit().putString(KEY_PLAYER_THEME, value.name).apply()
    }

    fun setLastPlayerScreen(value: LastPlayerScreen) {
        if (lastPlayerScreen.value == value) return
        lastPlayerScreen.value = value
        prefs.edit().putString(KEY_LAST_PLAYER_SCREEN, value.name).apply()
    }

    /**
     * Clamped to [DEFAULT_CACHE_LIMIT_BYTES]..[MAX_CACHE_LIMIT_BYTES] — the floor is the default, not zero.
     * Anything past [MAX_CACHE_LIMIT_BYTES] is [UNLIMITED_CACHE_LIMIT_BYTES].
     */
    fun setAudioCacheLimitBytes(value: Long) {
        val clamped = clampCacheLimit(value)
        audioCacheLimitBytes.value = clamped
        prefs.edit().putLong(KEY_CACHE_LIMIT, clamped).apply()
    }

    private fun clampCacheLimit(value: Long): Long =
        if (value > MAX_CACHE_LIMIT_BYTES) UNLIMITED_CACHE_LIMIT_BYTES
        else value.coerceAtLeast(DEFAULT_CACHE_LIMIT_BYTES)

    fun setShowCacheFolder(value: Boolean) {
        showCacheFolder.value = value
        prefs.edit().putBoolean(KEY_SHOW_CACHE_FOLDER, value).apply()
    }

    fun setLastfmEnabled(value: Boolean) {
        lastfmEnabled.value = value
        prefs.edit().putBoolean(KEY_LASTFM_ENABLED, value).apply()
    }

    fun setLastfmUsername(value: String) {
        lastfmUsername.value = value
        prefs.edit().putString(KEY_LASTFM_USERNAME, value).apply()
    }

    fun setLastfmSessionKey(value: String) {
        lastfmSessionKey.value = value
        putSecret(KEY_LASTFM_SESSION_KEY, value)
        // Disconnecting is a sign-out: the listens waiting to be delivered
        // belong to the account that just left and must not be sent under the
        // next one, nor left on disk for it to find.
        if (value.isBlank()) ScrobbleRetry.clearLastFm()
    }

    fun setLastfmApiKey(value: String) {
        lastfmApiKey.value = value
        putSecret(KEY_LASTFM_API_KEY, value)
    }

    fun setLastfmSecret(value: String) {
        lastfmSecret.value = value
        putSecret(KEY_LASTFM_SECRET, value)
    }

    fun setLastfmEndpoint(value: String) {
        lastfmEndpoint.value = value
        prefs.edit().putString(KEY_LASTFM_ENDPOINT, value).apply()
    }

    fun setSpotifySpdcToken(value: String) {
        spotifySpdcToken.value = value
        putSecret(KEY_SPOTIFY_SPDC_TOKEN, value)
        SpotifyToken.invalidate()
        // KO: Canvas is off by default; a token saved by someone who never chose otherwise turns it on.
        if (value.isNotBlank() && !prefs.contains(KEY_DISABLE_SPOTIFY_CANVAS)) {
            disableSpotifyCanvas.value = false
            updateEffectiveSpotifyCanvasSettings()
        }
    }

    fun setLastfmScrobbleEnabled(value: Boolean) {
        lastfmScrobbleEnabled.value = value
        if (!value) lastfmNowPlaying.value = false
        prefs.edit()
            .putBoolean(KEY_LASTFM_SCROBBLE_ENABLED, value)
            .putBoolean(KEY_LASTFM_NOW_PLAYING, if (value) lastfmNowPlaying.value else false)
            .apply()
    }

    fun setLastfmNowPlaying(value: Boolean) {
        if (!lastfmScrobbleEnabled.value && value) return
        lastfmNowPlaying.value = value
        prefs.edit().putBoolean(KEY_LASTFM_NOW_PLAYING, value).apply()
    }

    fun setOutputPcmMode(value: OutputPcmMode) {
        outputPcmMode.value = value
        prefs.edit().putString(KEY_OUTPUT_PCM_MODE, value.name).apply()
    }

    fun setPreferUsbDac(value: Boolean) {
        preferUsbDac.value = value
        prefs.edit().putBoolean(KEY_PREFER_USB_DAC, value).apply()
    }

    fun setBitPerfectMode(value: BitPerfectMode) {
        bitPerfectMode.value = value
        prefs.edit().putString(KEY_BIT_PERFECT_MODE, value.name).apply()
    }

    fun setUsbAllowFixedVolume(value: Boolean) {
        usbAllowFixedVolume.value = value
        prefs.edit().putBoolean(KEY_USB_ALLOW_FIXED_VOLUME, value).apply()
    }

    fun setConvertForLimitedDac(value: Boolean) {
        convertForLimitedDac.value = value
        prefs.edit().putBoolean(KEY_CONVERT_FOR_LIMITED_DAC, value).apply()
    }

    fun setLoudnessOffOnSpeaker(value: Boolean) {
        loudnessOffOnSpeaker.value = value
        prefs.edit().putBoolean(KEY_LOUDNESS_OFF_ON_SPEAKER, value).apply()
    }

    fun setLoudnessNormalization(value: Boolean) {
        loudnessNormalization.value = value
        prefs.edit().putBoolean(KEY_LOUDNESS_NORMALIZATION, value).apply()
    }

    fun setExportDownloads(value: Boolean) {
        exportDownloads.value = value
        prefs.edit().putBoolean(KEY_EXPORT_DOWNLOADS, value).apply()
    }

    fun setSyncDownloadedPlaylists(value: Boolean) {
        syncDownloadedPlaylists.value = value
        prefs.edit().putBoolean(KEY_SYNC_DOWNLOADED_PLAYLISTS, value).apply()
    }

    fun setDownloadLikedSongs(value: Boolean) {
        downloadLikedSongs.value = value
        prefs.edit().putBoolean(KEY_DOWNLOAD_LIKED_SONGS, value).apply()
    }

    fun setLastfmPrimaryArtistOnly(value: Boolean) {
        lastfmPrimaryArtistOnly.value = value
        prefs.edit().putBoolean(KEY_LASTFM_PRIMARY_ARTIST_ONLY, value).apply()
    }

    fun setScrobbleMinDuration(value: Int) {
        scrobbleMinDuration.value = value
        prefs.edit().putInt(KEY_SCROBBLE_MIN_DURATION, value).apply()
    }

    fun setScrobbleDelayPercent(value: Float) {
        scrobbleDelayPercent.value = value
        prefs.edit().putFloat(KEY_SCROBBLE_DELAY_PERCENT, value).apply()
    }

    fun setScrobbleDelaySeconds(value: Int) {
        scrobbleDelaySeconds.value = value
        prefs.edit().putInt(KEY_SCROBBLE_DELAY_SECONDS, value).apply()
    }

    fun setListenBrainzEnabled(value: Boolean) {
        listenBrainzEnabled.value = value
        prefs.edit().putBoolean(KEY_LISTENBRAINZ_ENABLED, value).apply()
    }

    fun setListenBrainzToken(value: String) {
        listenBrainzToken.value = value
        putSecret(KEY_LISTENBRAINZ_TOKEN, value)
        if (value.isBlank()) ScrobbleRetry.clearListenBrainz()
    }

    fun setListenBrainzPrimaryArtistOnly(value: Boolean) {
        listenBrainzPrimaryArtistOnly.value = value
        prefs.edit().putBoolean(KEY_LISTENBRAINZ_PRIMARY_ARTIST_ONLY, value).apply()
    }

    /** Writes through to the encrypted store; pass "" to disconnect. */
    fun setDiscordToken(value: String) {
        discordToken.value = value
        authStore.discordToken = value.ifEmpty { null }
    }

    fun setDiscordAccount(username: String, name: String, avatar: String?) {
        discordUsername.value = username
        discordName.value = name
        discordAvatar.value = avatar.orEmpty()
        prefs.edit()
            .putString(KEY_DISCORD_USERNAME, username)
            .putString(KEY_DISCORD_NAME, name)
            .putString(KEY_DISCORD_AVATAR, avatar.orEmpty())
            .apply()
    }

    fun setDiscordRpcEnabled(value: Boolean) {
        discordRpcEnabled.value = value
        prefs.edit().putBoolean(KEY_DISCORD_RPC_ENABLED, value).apply()
    }

    fun setDiscordUseDetails(value: Boolean) {
        discordUseDetails.value = value
        prefs.edit().putBoolean(KEY_DISCORD_USE_DETAILS, value).apply()
    }

    fun setDiscordShowAudioQuality(value: Boolean) {
        discordShowAudioQuality.value = value
        prefs.edit().putBoolean(KEY_DISCORD_SHOW_AUDIO_QUALITY, value).apply()
    }

    fun setDiscordAdvancedMode(value: Boolean) {
        discordAdvancedMode.value = value
        prefs.edit().putBoolean(KEY_DISCORD_ADVANCED_MODE, value).apply()
    }

    fun setDiscordStatus(value: String) {
        discordStatus.value = value
        prefs.edit().putString(KEY_DISCORD_STATUS, value).apply()
    }

    fun setDiscordActivityType(value: String) {
        discordActivityType.value = value
        prefs.edit().putString(KEY_DISCORD_ACTIVITY_TYPE, value).apply()
    }

    fun setDiscordActivityName(value: String) {
        discordActivityName.value = value
        prefs.edit().putString(KEY_DISCORD_ACTIVITY_NAME, value).apply()
    }

    fun setDiscordButton1Text(value: String) {
        discordButton1Text.value = value
        prefs.edit().putString(KEY_DISCORD_BUTTON_1_TEXT, value).apply()
    }

    fun setDiscordButton1Visible(value: Boolean) {
        discordButton1Visible.value = value
        prefs.edit().putBoolean(KEY_DISCORD_BUTTON_1_VISIBLE, value).apply()
    }

    fun setDiscordButton2Text(value: String) {
        discordButton2Text.value = value
        prefs.edit().putString(KEY_DISCORD_BUTTON_2_TEXT, value).apply()
    }

    fun setDiscordButton2Visible(value: Boolean) {
        discordButton2Visible.value = value
        prefs.edit().putBoolean(KEY_DISCORD_BUTTON_2_VISIBLE, value).apply()
    }

    fun setDiscordInfoDismissed(value: Boolean) {
        discordInfoDismissed.value = value
        prefs.edit().putBoolean(KEY_DISCORD_INFO_DISMISSED, value).apply()
    }

    fun setReplayGenres(value: Boolean) {
        replayGenres.value = value
        prefs.edit().putBoolean(KEY_REPLAY_GENRES, value).apply()
    }

    fun setFilterNonMusicAudio(value: Boolean) {
        filterNonMusicAudio.value = value
        prefs.edit().putBoolean(KEY_FILTER_NON_MUSIC_AUDIO, value).apply()
    }

    fun setLocalMusicSort(value: LocalMusicSort) {
        localMusicSort.value = value
        prefs.edit().putString(KEY_LOCAL_MUSIC_SORT, value.name).apply()
    }

    fun setDownloadedMusicSort(value: LocalMusicSort) {
        downloadedMusicSort.value = value
        prefs.edit().putString(KEY_DOWNLOADED_MUSIC_SORT, value.name).apply()
    }

    fun setLibrarySort(value: LibrarySort) {
        librarySort.value = value
        prefs.edit().putString(KEY_LIBRARY_SORT, value.name).apply()
    }

    fun setDetailSongSort(browseId: String, value: SongSort) {
        detailSongSorts.value = detailSongSorts.value + (browseId to value)
        prefs.edit().putString(
            KEY_DETAIL_SONG_SORTS,
            detailSongSorts.value.entries.joinToString(",") { (id, sort) -> "$id=${sort.name}" },
        ).apply()
    }

    fun setLocalMusicViewType(value: LibraryViewType) {
        localMusicViewType.value = value
        prefs.edit().putString(KEY_LOCAL_MUSIC_VIEW_TYPE, value.name).apply()
    }

    fun setDownloadedMusicViewType(value: LibraryViewType) {
        downloadedMusicViewType.value = value
        prefs.edit().putString(KEY_DOWNLOADED_MUSIC_VIEW_TYPE, value.name).apply()
    }

    fun setLocalMusicFolderUri(value: String) {
        localMusicFolderUri.value = value
        prefs.edit().putString(KEY_LOCAL_MUSIC_FOLDER_URI, value).apply()
    }

    fun setWebDavUrl(value: String) {
        val normalized = value.trim().trimEnd('/')
        webdavUrl.value = normalized
        prefs.edit().putString(KEY_WEBDAV_URL, normalized).apply()
        publishWebDavAuth()
    }

    fun setWebDavUsername(value: String) {
        val normalized = value.trim()
        webdavUsername.value = normalized
        prefs.edit().putString(KEY_WEBDAV_USERNAME, normalized).apply()
        publishWebDavAuth()
    }

    /** Writes through to the encrypted store; pass "" to forget. */
    fun setWebDavPassword(value: String) {
        webdavPassword.value = value
        authStore.webdavPassword = value.ifEmpty { null }
        publishWebDavAuth()
    }

    fun clearWebDav() {
        setWebDavUrl("")
        setWebDavUsername("")
        setWebDavPassword("")
    }

    fun setSmbHost(value: String) {
        val normalized = value.trim()
        smbHost.value = normalized
        prefs.edit().putString(KEY_SMB_HOST, normalized).apply()
        publishSmbAuth()
    }

    fun setSmbShare(value: String) {
        val normalized = value.trim().trim('/')
        smbShare.value = normalized
        prefs.edit().putString(KEY_SMB_SHARE, normalized).apply()
        publishSmbAuth()
    }

    fun setSmbBasePath(value: String) {
        val normalized = value.trim().trim('/')
        smbBasePath.value = normalized
        prefs.edit().putString(KEY_SMB_BASE_PATH, normalized).apply()
        publishSmbAuth()
    }

    fun setSmbUsername(value: String) {
        val normalized = value.trim()
        smbUsername.value = normalized
        prefs.edit().putString(KEY_SMB_USERNAME, normalized).apply()
        publishSmbAuth()
    }

    /** Writes through to the encrypted store; pass "" to forget. */
    fun setSmbPassword(value: String) {
        smbPassword.value = value
        authStore.smbPassword = value.ifEmpty { null }
        publishSmbAuth()
    }

    fun clearSmb() {
        setSmbHost("")
        setSmbShare("")
        setSmbBasePath("")
        setSmbUsername("")
        setSmbPassword("")
    }

    private fun publishSmbAuth() {
        if (!this::prefs.isInitialized || !this::authStore.isInitialized) return
        com.music.bitchord.data.smb.SmbAuth.update(
            smbHost.value,
            smbShare.value,
            smbBasePath.value,
            smbUsername.value,
            smbPassword.value,
        )
    }

    private fun publishWebDavAuth() {
        if (!this::prefs.isInitialized || !this::authStore.isInitialized) return
        com.music.bitchord.data.webdav.WebDavAuth.update(
            webdavUrl.value,
            webdavUsername.value,
            webdavPassword.value,
        )
    }

    private fun readLocalMusicSort(key: String): LocalMusicSort =
        prefs.getString(key, null)
            ?.let { saved -> LocalMusicSort.entries.firstOrNull { it.name == saved } }
            ?: LocalMusicSort.TITLE_ASC

    private fun readLibraryViewType(key: String): LibraryViewType =
        prefs.getString(key, null)
            ?.let { saved -> LibraryViewType.entries.firstOrNull { it.name == saved } }
            ?: LibraryViewType.LIST

    /**
     * Pins or unpins [browseId], returning whether it is pinned afterwards.
     *
     * Pinning past [MAX_PINNED_PLAYLISTS] is refused rather than evicting the
     * oldest pin: a silent swap would mean a playlist someone pinned on purpose
     * disappears from the row without them ever having touched it, the moment
     * they pin a sixth. Unpinning always succeeds.
     */
    fun togglePinnedPlaylist(browseId: String): Boolean {
        val current = pinnedPlaylists.value
        val updated = when {
            browseId in current -> current - browseId
            current.size >= MAX_PINNED_PLAYLISTS -> return false
            else -> current + browseId
        }
        pinnedPlaylists.value = updated
        prefs.edit().putString(KEY_PINNED_PLAYLISTS, updated.joinToString(",")).apply()
        return browseId in updated
    }

    private fun readDetailSongSorts(): Map<String, SongSort> =
        prefs.getString(KEY_DETAIL_SONG_SORTS, null)
            ?.split(",")
            ?.mapNotNull { entry ->
                val id = entry.substringBefore('=', "")
                val sort = SongSort.entries.firstOrNull { it.name == entry.substringAfter('=', "") }
                if (id.isBlank() || sort == null) null else id to sort
            }
            ?.toMap()
            ?: emptyMap()

    private fun readPinnedPlaylists(): List<String> {
        val stored = prefs.getString(KEY_PINNED_PLAYLISTS, null) ?: return emptyList()
        return stored.split(",").filter { it.isNotBlank() }
    }

    /** Forgets the account: token and cached profile. */
    fun clearDiscordAccount() {
        setDiscordToken("")
        setDiscordAccount("", "", null)
    }

    // ── Backup ──────────────────────────────────────────────────────────────

    /**
     * Every stored preference, for an export.
     *
     * Read off the preference file wholesale rather than assembled from the
     * flows above, so a setting added in a later build is in the backup the day
     * it is added instead of the day somebody remembers to list it here. What is
     * *left out* is therefore the part worth stating explicitly, and it is
     * [SECRETS]: an export is a file the user is about to put in Drive or a
     * chat, and a scrobbler session key or an API secret in it is a credential
     * that has left the device in plain text. Signing back in after a restore is
     * a minute; a leaked session key is not recoverable at all.
     *
     * The Discord token is not here for the same reason and one more: it never
     * reaches this file. It lives in the encrypted store — see [AuthStore] — and
     * so does the YouTube cookie, which means neither can be exported by
     * accident.
     */
    fun exportPrefs(): Map<String, Any?> {
        if (!this::prefs.isInitialized) return emptyMap()
        return prefs.all.filterKeys { it !in SECRETS && it !in DEVICE_LOCAL }
    }

    /**
     * Replaces the preference file with [values] and re-reads it.
     *
     * A replace, not a merge: a partial restore leaves a device holding half of
     * one configuration and half of another, which is the one outcome nobody
     * asked for. Keys in [SECRETS] survive untouched — they were never in the
     * file being restored from, and clearing them would sign the user out of
     * services the backup has nothing to say about.
     */
    fun importPrefs(values: Map<String, Any?>) {
        if (!this::prefs.isInitialized) return
        val kept = prefs.all.filterKeys { it in SECRETS || it in DEVICE_LOCAL }
        prefs.edit().apply {
            clear()
            val incoming = values.filterKeys { it !in SECRETS && it !in DEVICE_LOCAL }
            (kept + incoming).forEach { (key, value) ->
                when (value) {
                    is Boolean -> putBoolean(key, value)
                    is Int -> putInt(key, value)
                    is Long -> putLong(key, value)
                    is Float -> putFloat(key, value)
                    is String -> putString(key, value)
                    is Set<*> -> putStringSet(key, value.filterIsInstance<String>().toSet())
                    else -> Unit
                }
            }
        }.apply()
        reload()
    }

    /**
     * Credentials kept in the settings file before they had a store of their
     * own: moved over once, and taken out of the settings file only after the
     * copy reads back, so a failure part-way leaves them where they were.
     */
    private fun moveSecrets() {
        val stale = SECRETS.filter { prefs.contains(it) }
        if (stale.isEmpty()) return
        val edit = secrets.edit()
        stale.forEach { key ->
            if (!secrets.contains(key)) edit.putString(key, prefs.getString(key, null))
        }
        if (!edit.commit()) return
        val moved = stale.filter { secrets.contains(it) }
        prefs.edit().apply { moved.forEach { remove(it) } }.commit()
    }

    /**
     * Preferences an export must not carry — credentials, not configuration.
     * See [exportPrefs].
     */
    private val SECRETS = setOf(
        KEY_LASTFM_SESSION_KEY,
        KEY_LASTFM_API_KEY,
        KEY_LASTFM_SECRET,
        KEY_LISTENBRAINZ_TOKEN,
        KEY_SPOTIFY_SPDC_TOKEN,
        KEY_CLAUDE_API_KEY,
        KEY_EXIM_API_KEY,
    )

    /**
     * Preferences that describe *this device* rather than this configuration,
     * and so are neither exported nor overwritten by an import.
     *
     * [Downloads][com.music.bitchord.download.Downloads] keeps its record of
     * what is saved in this same preference file, and that record is a list of
     * files on this phone's storage. Carrying it into a backup would restore a
     * folder full of tracks that are not here; clearing it on import would leave
     * the files on disk with nothing pointing at them, which is worse — the
     * Downloads page would read as empty while the space stayed used.
     */
    private val DEVICE_LOCAL = setOf(
        com.music.bitchord.data.RestoreGuard.KEY_INSTALL_TOKEN,
        "downloaded_tracks",
        "downloaded_tracks_metadata",
        "downloaded_collections",
        KEY_LOCAL_MUSIC_FOLDER_URI,
        KEY_LAST_VERSION_CODE,
        KEY_ONBOARDING_COMPLETE,
        // KO: which version's what's-new this device has shown is this device's own.
        KEY_WHATS_NEW_SEEN,
        // KO: and which button hints it has shown.
        KEY_LYRICS_HINTS_SEEN,
        // What this device has spent on Claude and the rate it last fetched: an
        // older settings file brought in must not roll the month's spending back
        // and let the limits through again.
        KEY_CLAUDE_USAGE,
        KEY_CLAUDE_USAGE_HISTORY,
        KEY_CLAUDE_TODAY,
        KEY_FETCHED_RATE,
    )

    const val DEFAULT_CACHE_LIMIT_BYTES = 512L * 1024 * 1024
    const val MAX_CACHE_LIMIT_BYTES = 10L * 1024 * 1024 * 1024

    /** The cache limit with no ceiling: only free storage bounds it. */
    const val UNLIMITED_CACHE_LIMIT_BYTES = Long.MAX_VALUE

    const val MIN_LYRICS_OFFSET_MS = -5_000
    const val MAX_LYRICS_OFFSET_MS = 5_000

    const val DEFAULT_UPGRADE_LENGTH_SLACK_SECONDS = 5
    const val MIN_UPGRADE_LENGTH_SLACK_SECONDS = 0
    const val MAX_UPGRADE_LENGTH_SLACK_SECONDS = 10

    private const val DEFAULT_PERFORMANCE_REFRESH_RATE = 120

    private fun normalizePerformanceRefreshRate(value: Int): Int =
        value.takeIf { it in 50..240 } ?: DEFAULT_PERFORMANCE_REFRESH_RATE

    fun normalizeSignatureApiUrl(raw: String): String =
        raw.trim().trimEnd('/').take(500)

    private const val KEY_QUALITY_LEGACY = "audio_quality"
    private const val KEY_QUALITY_WIFI = "audio_quality_wifi"
    private const val KEY_QUALITY_CELLULAR = "audio_quality_cellular"
    private const val KEY_UPGRADE_LENGTH_SLACK_SECONDS = "upgrade_length_slack_seconds"
    private const val KEY_QUALITY_DOWNLOAD = "audio_quality_download"
    private const val KEY_WIFI_ONLY_DOWNLOADS = "wifi_only_downloads"
    private const val KEY_EXPORT_DOWNLOADS = "export_downloads"
    private const val KEY_SYNC_DOWNLOADED_PLAYLISTS = "sync_downloaded_playlists"
    private const val KEY_DOWNLOAD_LIKED_SONGS = "download_liked_songs"
    private const val KEY_CROSSFADE = "crossfade_seconds"
    private const val KEY_SMART_FADE = "smart_fade_enabled"
    private const val KEY_AUTOMIX_ART_TRANSITION = "automix_art_transition"
    private const val KEY_AUTOMIX_MINI_ART_TRANSITION = "automix_mini_art_transition"
    private const val KEY_SLEEP_TIMER_FADE_OUT = "sleep_timer_fade_out"
    private const val KEY_AUTOMIX_PERFORMANCE_MODE = "automix_performance_mode"
    private const val KEY_SKIP_SILENCE = "skip_silence"
    private const val KEY_OUTPUT_PCM_MODE = "output_pcm_mode"
    private const val KEY_PREFER_USB_DAC = "prefer_usb_dac"
    private const val KEY_BIT_PERFECT_MODE = "bit_perfect_mode"
    private const val KEY_USB_ALLOW_FIXED_VOLUME = "usb_allow_fixed_volume"
    private const val KEY_CONVERT_FOR_LIMITED_DAC = "convert_for_limited_dac"
    private const val KEY_LOUDNESS_NORMALIZATION = "loudness_normalization"
    private const val KEY_LOUDNESS_OFF_ON_SPEAKER = "loudness_off_on_speaker"
    private const val KEY_DOLBY_ATMOS = "dolby_atmos"
    private const val KEY_DIRECT_SOURCE_STREAM = "direct_source_stream"
    private const val KEY_YOUTUBE_PREMIUM_AUDIO = "youtube_premium_audio"
    private const val KEY_SPATIAL_AUDIO = "spatial_audio"
    private const val KEY_EQ_ENABLED = "equalizer_enabled"
    private const val KEY_EQ_MODE = "equalizer_mode"
    private const val KEY_EQ_TONE_X = "equalizer_tone_x"
    private const val KEY_EQ_TONE_Y = "equalizer_tone_y"
    private const val KEY_EQ_FOCUSED = "equalizer_focused"
    private const val KEY_EQ_BALANCE = "equalizer_balance"
    private const val KEY_EQ_BANDS = "equalizer_bands"
    private const val KEY_SPEED = "playback_speed"
    private const val KEY_THEME = "theme_mode"
    private const val KEY_APP_FONT = "app_font"
    private const val KEY_AUTOPLAY = "autoplay"
    private const val KEY_SHUFFLE_ENABLED = "shuffle_enabled"
    private const val KEY_REPEAT_MODE = "repeat_mode"
    private const val KEY_NERD_STATS = "show_nerd_stats"
    private const val KEY_BEST_PART = "show_best_part"
    private const val KEY_LISTEN_TOGETHER_BUTTON = "show_listen_together_button"
    private const val KEY_CACHE_LIMIT = "audio_cache_limit_bytes"
    private const val KEY_REDUCE_ANIMATION = "reduce_animation"
    private const val KEY_ONBOARDING_COMPLETE = "onboarding_complete"
    private const val KEY_HIGH_PERFORMANCE_MODE = "high_performance_mode"
    private const val KEY_PERFORMANCE_REFRESH_RATE = "performance_refresh_rate"
    private const val KEY_STOP_ON_TASK_REMOVED = "stop_on_task_removed"
    private const val KEY_INDEPENDENT_VOLUME = "ko_independent_volume"
    private const val KEY_APP_VOLUME = "ko_app_volume"
    private const val KEY_HIDE_VOLUME_BAR = "hide_volume_bar"
    private const val KEY_HIDE_STATUS_BAR_IN_PLAYER = "hide_status_bar_in_player"
    private const val KEY_HIDE_SONG_STATUS = "hide_song_status"
    private const val KEY_HIDE_LYRICS_PREVIEW = "hide_lyrics_preview"
    private const val KEY_LYRICS_CARD_LOGO = "lyrics_card_logo"
    private const val KEY_SHOW_QUEUE_HISTORY = "show_queue_history"
    private const val KEY_SWIPE_TO_PLAY_NEXT = "swipe_to_play_next"
    private const val KEY_DONT_REPEAT_SUGGESTIONS = "dont_repeat_suggestions"
    private const val KEY_PREFER_MUSIC_ONLY = "prefer_music_only"
    private const val KEY_HIDE_RECENTS = "hide_recents"
    private const val KEY_HIDE_HOME_VIDEOS = "hide_home_videos"
    private const val KEY_HIDE_TOP_PICKS = "hide_top_picks"
    private const val KEY_HIDE_HOME_MOODS = "hide_home_moods"
    private const val KEY_SQUARE_VIDEO_THUMBNAILS = "square_video_thumbnails"
    private const val KEY_SMART_VERSION_ALIGNMENT = "smart_version_alignment"
    private const val KEY_REDUCE_BLUR = "reduce_dynamic_blur"
    private const val KEY_DISABLE_BLEND_EFFECTS = "disable_blend_effects"
    private const val KEY_LIQUID_GLASS = "liquid_glass"
    private const val KEY_GLASS_PERFORMANCE = "glass_performance"
    private const val KEY_PROGRESSIVE_BLUR = "progressive_blur"
    private const val KEY_LYRICS_BLUR = "lyrics_blur"
    private const val KEY_LYRICS_OFFSET_MS = "lyrics_offset_ms"
    private const val KEY_TRANSLATION_LANGUAGE = "translation_language"
    private const val KEY_CLAUDE_API_KEY = "claude_api_key"
    private const val KEY_CLAUDE_TRANSLATION = "claude_translation"
    private const val KEY_AUTO_CLAUDE_TRANSLATION = "ko_auto_claude_translation"
    private const val KEY_WELCOME_GUIDE_STATE = "ko_welcome_guide_state"
    private const val KEY_CLAUDE_MODEL = "claude_model"
    private const val KEY_CLAUDE_SPEECH = "claude_speech"
    private const val KEY_CLAUDE_MODE = "claude_mode"
    private const val KEY_CLAUDE_MONTHLY_CAP = "ko_claude_monthly_cap"
    private const val KEY_FLOATING_LYRICS_PINNED = "ko_floating_lyrics_pinned"
    private const val KEY_FLOATING_LYRICS_NEXT_LINE = "ko_floating_lyrics_next_line"
    private const val KEY_FLOATING_LYRICS_EDGE = "ko_floating_lyrics_edge"
    private const val KEY_FLOATING_LYRICS_COLOR = "ko_floating_lyrics_color"
    private const val KEY_FLOATING_LYRICS_OFFSET = "ko_floating_lyrics_offset"
    private const val KEY_PRONUNCIATION_MODE = "ko_pronunciation_mode"
    private const val KEY_CLAUDE_INSTRUCTIONS = "ko_claude_instructions"
    private const val KEY_SONG_BACKGROUND = "ko_song_background"
    private const val KEY_SONG_BACKGROUND_WIDEN = "ko_song_background_widen"
    private const val KEY_SAME_SONG_LINKS = "ko_same_song_links"
    private const val KEY_SONG_BACKGROUND_SONNET = "ko_song_background_sonnet"
    private const val KEY_QUEUE_TIDY_AUTO = "ko_queue_tidy_auto"
    private const val KEY_RADIO_FRESH_DAYS = "ko_radio_fresh_days"
    private const val KEY_FURIGANA_HANGUL = "ko_furigana_hangul"
    private const val KEY_WHATS_NEW_SEEN = "ko_whats_new_seen"
    private const val KEY_SPOTIFY_CLAUDE_MATCH = "ko_spotify_claude_match"
    private const val KEY_WHATS_NEW_NEVER = "ko_whats_new_never"
    private const val KEY_LYRICS_HINTS_SEEN = "ko_lyrics_hints_seen"
    private const val KEY_TRANSLATE_AHEAD_FURIGANA = "ko_ahead_furigana"
    private const val KEY_RADIO_FRESH_DROP = "ko_radio_fresh_drop"
    private const val KEY_BLUETOOTH_LYRICS = "ko_bluetooth_lyrics"
    private const val KEY_BLUETOOTH_LYRICS_SHOW = "ko_bluetooth_lyrics_show"
    private const val KEY_BLUETOOTH_LYRICS_EARPHONES = "ko_bluetooth_lyrics_earphones"

    /** The periods Settings offers for [radioFreshDays]; 0 is off. */
    val RADIO_FRESH_DAY_CHOICES = listOf(0, 7, 30, 90)

    const val BLUETOOTH_LYRICS_ORIGINAL = 0
    /** The translation only: a line with none leaves the song's own title showing. */
    const val BLUETOOTH_LYRICS_TRANSLATION = 1
    const val BLUETOOTH_LYRICS_TRANSLATION_OR_ORIGINAL = 2
    private const val KEY_BETA_UPDATES = "ko_beta_updates"
    private const val KEY_CLAUDE_INSTRUCTIONS_MEANING = "ko_claude_instructions_meaning"
    private const val KEY_KRW_RATE_MODE = "ko_krw_rate_mode"
    private const val KEY_KRW_RATE_SOURCE = "ko_krw_rate_source"
    private const val KEY_EXIM_API_KEY = "ko_exim_api_key"
    private const val KEY_CARD_FEE_PERCENT = "ko_card_fee_percent"
    private const val KEY_FETCHED_RATE = "ko_fetched_rate"
    private const val KEY_MONEY_DISPLAY = "ko_money_display"
    private const val KEY_KRW_PER_USD = "ko_krw_per_usd"
    private const val KEY_CLAUDE_CAP_WARN = "ko_claude_cap_warn"
    private const val KEY_CLAUDE_DAILY_CAP = "ko_claude_daily_cap"
    private const val KEY_CLAUDE_TODAY = "ko_claude_today"
    private const val KEY_TRANSLATE_AHEAD_CHUNK = "ko_translate_ahead_chunk"
    private const val KEY_CLAUDE_SONNET_STAND_IN = "ko_claude_sonnet_stand_in"
    private const val KEY_CLAUDE_READING = "ko_claude_reading"
    private const val KEY_FLOATING_LYRICS = "ko_floating_lyrics"
    private const val KEY_FLOATING_LYRICS_LOCKED = "ko_floating_lyrics_locked"
    private const val KEY_TRANSLATE_AHEAD_INTRO = "ko_translate_ahead_intro"
    private const val KEY_FLOATING_LYRICS_SIZE = "ko_floating_lyrics_size"
    private const val KEY_FLOATING_LYRICS_OPACITY = "ko_floating_lyrics_opacity"
    private const val KEY_FLOATING_LYRICS_SHOW = "ko_floating_lyrics_show"
    private const val KEY_TRANSLATE_AHEAD_MODEL = "ko_translate_ahead_model"
    private const val KEY_TRANSLATE_AHEAD_READING = "ko_translate_ahead_reading"
    private const val KEY_CLAUDE_USAGE = "claude_usage"
    private const val KEY_CLAUDE_USAGE_HISTORY = "ko_claude_usage_history"
    private const val KEY_KEEP_CLAUDE_TRANSLATIONS = "ko_keep_claude_translations"
    private const val KEY_KEPT_STORE_LIMIT_MB = "ko_kept_store_limit_mb"
    private const val KEY_DOWNLOAD_TRANSLATIONS_BATCH = "ko_download_translations_batch"
    private const val KEY_AHEAD_WATCH_HOURS = "ko_ahead_watch_hours"
    private const val KEY_ANIMATED_CANVAS = "animated_canvas"
    private const val KEY_CANVAS_OVER_CELLULAR = "canvas_over_cellular"
    private const val KEY_DISABLE_SPOTIFY_CANVAS = "disable_spotify_canvas"
    private const val KEY_SPOTIFY_CANVAS_AUTO_HIDE = "spotify_canvas_auto_hide"
    private const val KEY_KO_CANVAS_AUTO_HIDE_RESET = "ko_canvas_auto_hide_reset_v1"
    private const val KEY_PRIORITIZE_SPOTIFY_CANVAS = "prioritize_spotify_canvas"
    private const val KEY_SIGNATURE_API_ENABLED = "signature_api_enabled"
    private const val KEY_SIGNATURE_API_URL = "signature_api_url"
    private const val KEY_FULL_BLEED_ARTWORK = "full_bleed_artwork"
    private const val KEY_FULL_BLEED_DETAIL_ARTWORK = "full_bleed_detail_artwork"
    private const val KEY_SHOW_TOTAL_DURATION = "show_total_duration"
    private const val KEY_PLAYER_THEME = "player_theme"
    private const val KEY_LEGACY_MESH_GRADIENT = "legacy_mesh_gradient"
    private const val KEY_LAST_PLAYER_SCREEN = "last_player_screen"
    private const val KEY_SYNCED_LYRICS = "synced_lyrics"
    private const val KEY_RESUME_ON_HEADPHONES = "ko_resume_on_headphones"
    private const val KEY_KEEP_DOWNLOAD_TRANSLATIONS = "ko_keep_download_translations"
    private const val KEY_LOCK_SCREEN_LYRICS = "ko_lock_screen_lyrics"
    private const val KEY_WAVEFORM_SEEK_BAR = "ko_waveform_seek_bar"
    private const val KEY_LYRICS_SUB_SIZE = "ko_lyrics_sub_size"
    private const val KEY_AHEAD_LIVE_UPDATES = "ko_ahead_live_updates"
    private const val KEY_WAVEFORM_PLAYED = "ko_waveform_played"
    private const val KEY_LYRICS_SOURCES = "lyrics_sources"
    private const val KEY_LYRICS_SOURCES_SEEN = "lyrics_sources_seen"
    private const val KEY_LYRICS_SOURCE_ORDER = "lyrics_source_order"
    private const val KEY_PRIORITIZE_SYLLABLE_SYNC = "prioritize_syllable_sync"
    private const val KEY_REPLAY_GENRES = "replay_genres"
    private const val KEY_FILTER_NON_MUSIC_AUDIO = "filter_non_music_audio"
    private const val KEY_SHOW_CACHE_FOLDER = "show_cache_folder"
    private const val KEY_LOCAL_MUSIC_SORT = "local_music_sort"
    private const val KEY_DOWNLOADED_MUSIC_SORT = "downloaded_music_sort"
    private const val KEY_LIBRARY_SORT = "library_sort"
    private const val KEY_DETAIL_SONG_SORTS = "detail_song_sorts"
    private const val KEY_LOCAL_MUSIC_VIEW_TYPE = "local_music_view_type"
    private const val KEY_DOWNLOADED_MUSIC_VIEW_TYPE = "downloaded_music_view_type"
    private const val KEY_LOCAL_MUSIC_FOLDER_URI = "local_music_folder_uri"
    private const val KEY_WEBDAV_URL = "webdav_url"
    private const val KEY_WEBDAV_USERNAME = "webdav_username"
    private const val KEY_SMB_HOST = "smb_host"
    private const val KEY_SMB_SHARE = "smb_share"
    private const val KEY_SMB_BASE_PATH = "smb_base_path"
    private const val KEY_SMB_USERNAME = "smb_username"
    private const val KEY_PINNED_PLAYLISTS = "pinned_playlists"

    private const val KEY_LASTFM_ENABLED = "lastfm_enabled"
    private const val KEY_LASTFM_USERNAME = "lastfm_username"
    private const val KEY_LASTFM_SESSION_KEY = "lastfm_session_key"
    private const val KEY_LASTFM_API_KEY = "lastfm_api_key"
    private const val KEY_LASTFM_SECRET = "lastfm_secret"
    private const val KEY_LASTFM_ENDPOINT = "lastfm_endpoint"
    private const val KEY_LASTFM_SCROBBLE_ENABLED = "lastfm_scrobble_enabled"
    private const val KEY_LASTFM_NOW_PLAYING = "lastfm_now_playing"
    private const val KEY_LASTFM_PRIMARY_ARTIST_ONLY = "lastfm_primary_artist_only"
    private const val KEY_SCROBBLE_MIN_DURATION = "scrobble_min_duration"
    private const val KEY_SCROBBLE_DELAY_PERCENT = "scrobble_delay_percent"
    private const val KEY_SCROBBLE_DELAY_SECONDS = "scrobble_delay_seconds"
    private const val KEY_LISTENBRAINZ_ENABLED = "listenbrainz_enabled"
    private const val KEY_LISTENBRAINZ_TOKEN = "listenbrainz_token"
    private const val KEY_LISTENBRAINZ_PRIMARY_ARTIST_ONLY = "listenbrainz_primary_artist_only"
    private const val KEY_SPOTIFY_SPDC_TOKEN = "spotify_spdc_token"

    private const val KEY_DISCORD_USERNAME = "discord_username"
    private const val KEY_DISCORD_NAME = "discord_name"
    private const val KEY_DISCORD_AVATAR = "discord_avatar"
    private const val KEY_DISCORD_RPC_ENABLED = "discord_rpc_enabled"
    private const val KEY_DISCORD_USE_DETAILS = "discord_use_details"
    private const val KEY_DISCORD_SHOW_AUDIO_QUALITY = "discord_show_audio_quality"
    private const val KEY_DISCORD_ADVANCED_MODE = "discord_advanced_mode"
    private const val KEY_DISCORD_STATUS = "discord_status"
    private const val KEY_DISCORD_ACTIVITY_TYPE = "discord_activity_type"
    private const val KEY_DISCORD_ACTIVITY_NAME = "discord_activity_name"
    private const val KEY_DISCORD_BUTTON_1_TEXT = "discord_button_1_text"
    private const val KEY_DISCORD_BUTTON_1_VISIBLE = "discord_button_1_visible"
    private const val KEY_DISCORD_BUTTON_2_TEXT = "discord_button_2_text"
    private const val KEY_DISCORD_BUTTON_2_VISIBLE = "discord_button_2_visible"
    private const val KEY_DISCORD_INFO_DISMISSED = "discord_info_dismissed"
    private const val KEY_LAST_VERSION_CODE = "last_version_code"
}



