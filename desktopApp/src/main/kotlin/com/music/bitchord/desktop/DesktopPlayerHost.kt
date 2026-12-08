package com.music.bitchord.desktop

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.music.bitchord.data.canvas.CanvasArtwork
import com.music.bitchord.data.lyrics.Furigana
import com.music.bitchord.data.lyrics.HangulReading
import com.music.bitchord.data.lyrics.LyricLine
import com.music.bitchord.data.lyrics.LyricsSource
import com.music.bitchord.data.lyrics.LyricsTranslation
import com.music.bitchord.data.lyrics.SongBackgrounds
import com.music.bitchord.data.model.Song
import com.music.bitchord.data.settings.AudioQuality
import com.music.bitchord.data.settings.LastPlayerScreen
import com.music.bitchord.data.settings.MixBlend
import com.music.bitchord.data.settings.MixTransitionView
import com.music.bitchord.data.settings.PlayerTheme
import com.music.bitchord.data.settings.SmartAnalysis
import com.music.bitchord.data.settings.TransitionWindow
import com.music.bitchord.ui.player.AudioOutputDevice
import com.music.bitchord.ui.player.AudioOutputKind
import com.music.bitchord.ui.player.CanvasVideoSpec
import com.music.bitchord.ui.player.LyricsRomanizationResult
import com.music.bitchord.ui.player.LyricsTranslationResult
import com.music.bitchord.ui.player.MAX_LYRICS_OFFSET_MS
import com.music.bitchord.ui.player.MIN_LYRICS_OFFSET_MS
import com.music.bitchord.ui.player.OutputFormatUi
import com.music.bitchord.ui.player.PartyUi
import com.music.bitchord.ui.player.PlayerHost
import com.music.bitchord.ui.player.PlayerSettingsSource
import com.music.bitchord.ui.player.SystemVolume
import dev.chrisbanes.haze.HazeState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.withContext
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/**
 * The desktop's answers to the shared player's [PlayerHost].
 *
 * The player itself is the phone's, line for line; this is only what sits
 * under it here — the desktop's settings, its FFmpeg Canvas decoder, its mixers
 * as outputs, its party, its translation client. The window keeps the few
 * pieces of live state it owns ([volumeLevel], [pipelineDialog]) up to date.
 */
internal object DesktopPlayerHost : PlayerHost {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override val settings: DesktopPlayerSettings = DesktopPlayerSettings

    override fun cachedCanvas(song: Song): CanvasArtwork? = DesktopCanvasClient.cached(song)?.toShared()

    override suspend fun canvasFor(song: Song): CanvasArtwork? =
        withContext(Dispatchers.IO) { DesktopCanvasClient.lookup(song) }?.toShared()

    @Composable
    override fun CanvasVideo(spec: CanvasVideoSpec, modifier: Modifier) = DesktopCanvasVideo(spec, modifier)

    // Local files carry their art on the row already; there is no remote store to ask.
    @Composable
    override fun rememberRemoteArtworkUrl(song: Song?): String? = song?.thumbnailUrl

    /** The player's volume, 0..1, as the window holds it. */
    val volumeLevel = MutableStateFlow(1f)

    /** Where a drag on the player's volume bar goes — set by the window. */
    @Volatile
    var onVolumeChange: (Float) -> Unit = { volumeLevel.value = it }

    override val volume: SystemVolume = object : SystemVolume {
        override val level: StateFlow<Float> = volumeLevel.asStateFlow()
        override fun set(level: Float) = onVolumeChange(level.coerceIn(0f, 1f))
        override fun refresh() = Unit
    }

    /** The last list handed to the drawer, for turning a row's id back into a mixer. */
    @Volatile
    private var listed: List<String> = listOf(DesktopAudioDevices.SYSTEM_DEFAULT)

    @Composable
    override fun rememberAudioOutputs(): List<AudioOutputDevice> {
        val selected by DesktopAudioDevices.selected.collectAsState()
        val changes by DesktopAudioDevices.changes.collectAsState()
        val language by DesktopStrings.language.collectAsState()
        var devices by remember { mutableStateOf<List<DesktopAudioDevice>>(emptyList()) }
        LaunchedEffect(changes) {
            val enumerated = withContext(Dispatchers.IO) { DesktopAudioDevices.available() }
            listed = listOf(DesktopAudioDevices.SYSTEM_DEFAULT) + enumerated.map { it.id }
            devices = enumerated
        }
        val systemDefaultLabel = remember(language) {
            DesktopStrings["d_system_default", "System default"]
        }
        return remember(selected, devices, systemDefaultLabel) {
            buildAudioOutputDevices(
                selected = selected,
                devices = devices,
                systemDefaultLabel = systemDefaultLabel,
            )
        }
    }

    @Composable
    override fun rememberOutputPicker(onOpen: () -> Unit): () -> Unit = onOpen

    override fun selectAudioOutput(id: Int?) {
        val device = id?.let { listed.getOrNull(it) } ?: DesktopAudioDevices.SYSTEM_DEFAULT
        DesktopAudioDevices.select(device)
    }

    /** The engine's output stage, kept current by the window. */
    val pipeline = MutableStateFlow(DesktopAudioPipeline())

    override val outputFormat: StateFlow<OutputFormatUi> = pipeline
        .map { it.toOutputFormat() }
        .stateIn(scope, SharingStarted.Eagerly, OutputFormatUi())

    override val party: StateFlow<PartyUi> = DesktopListenTogether.state
        .map {
            PartyUi(
                inParty = it.inParty,
                controlsLocked = it.controlsLocked,
                members = it.members,
                you = it.you,
                code = it.code,
            )
        }
        .stateIn(scope, SharingStarted.Eagerly, PartyUi())

    override fun claudeTranslationLive(): Boolean = DesktopLyricsSettings.claudeLive

    /**
     * KO: as the phone's, without its batch translation: Claude where it is on and usable, Google
     * Translate otherwise or when Claude fails. A long press ([fresh]) asks again, reading the song's
     * background first where that is on.
     */
    override suspend fun translateLyrics(
        trackId: String,
        lines: List<LyricLine>,
        targetLanguageTag: String,
        fresh: Boolean,
        cacheOnly: Boolean,
    ): LyricsTranslationResult {
        val claudeLive = DesktopLyricsSettings.claudeLive
        if (fresh && claudeLive) {
            SongBackgrounds.nameOf(trackId)?.let { name ->
                runCatching { SongBackgrounds.ensure(name, targetLanguageTag, lines.map { it.text }) }
                    .onFailure { if (it is kotlinx.coroutines.CancellationException) throw it }
            }
        }
        val result = LyricsTranslation.translate(
            trackId, lines, targetLanguageTag, fresh = fresh, cacheOnly = cacheOnly,
        )
        return when (result) {
            is LyricsTranslation.Result.Translated -> LyricsTranslationResult.Translated(
                lines = result.lines,
                byClaude = result.engine == LyricsTranslation.Engine.CLAUDE,
                // A Google answer read from storage only "fell back" when Claude would have been asked.
                claudeFellBack = result.claudeFellBack && (!cacheOnly || claudeLive),
                claudeFailure = result.claudeFailure,
                sonnetStandIn = result.sonnetStandIn,
                fromCache = result.fromCache,
                kept = result.kept,
            )
            is LyricsTranslation.Result.SameLanguage -> LyricsTranslationResult.SameLanguage(result.language)
            LyricsTranslation.Result.Unavailable -> LyricsTranslationResult.Unavailable
        }
    }

    override val translationStoreChanges: kotlinx.coroutines.flow.Flow<Unit> by lazy {
        LyricsTranslation.translationsChanged.map { }
    }

    /** KO: Claude's furigana for a Japanese song, in kana or Hangul as Settings asks. */
    override suspend fun furiganaLyrics(trackId: String, lines: List<LyricLine>, storedOnly: Boolean): List<String?>? {
        val script = if (DesktopLyricsSettings.furiganaHangul.value) Furigana.Script.HANGUL else Furigana.Script.HIRAGANA
        return LyricsTranslation.claudeFurigana(trackId, lines, script, storedOnly = storedOnly)?.lines
    }

    /**
     * KO: the pronunciation button, as on the phone: the free Hangul reading (Google's romanisation
     * written in Hangul), Claude's reading, or the romanisation as it is — and Claude's for one song
     * on a long press ([preferClaude]).
     */
    override suspend fun romanizeLyrics(
        trackId: String,
        lines: List<LyricLine>,
        targetLanguageTag: String,
        preferClaude: Boolean,
        cacheOnly: Boolean,
    ): LyricsRomanizationResult {
        val mode = DesktopLyricsSettings.pronunciationMode.value
        fun claude(result: LyricsTranslation.RomanizationResult?) =
            (result as? LyricsTranslation.RomanizationResult.Romanized)
                ?.let { LyricsRomanizationResult.Romanized(it.lines, byClaude = true) }
        if (cacheOnly) {
            claude(LyricsTranslation.claudeReading(trackId, lines, targetLanguageTag, storedOnly = true, quiet = true))
                ?.let { return it }
            if (mode == DesktopLyricsSettings.PRONOUNCE_CLAUDE) return LyricsRomanizationResult.Unavailable
        }
        if (preferClaude || mode == DesktopLyricsSettings.PRONOUNCE_CLAUDE) {
            claude(LyricsTranslation.claudeReading(trackId, lines, targetLanguageTag, force = preferClaude))
                ?.let { return it }
        } else if (mode == DesktopLyricsSettings.PRONOUNCE_FREE) {
            // A reading Claude already wrote for this song is better than the free one, and costs nothing now.
            claude(LyricsTranslation.claudeReading(trackId, lines, targetLanguageTag, storedOnly = true))
                ?.let { return it }
        }
        return when (val result = LyricsTranslation.romanize(trackId, lines, targetLanguageTag, cacheOnly = cacheOnly)) {
            is LyricsTranslation.RomanizationResult.Romanized -> {
                val korean = targetLanguageTag.trim().lowercase().substringBefore('-').substringBefore('_') == "ko"
                LyricsRomanizationResult.Romanized(
                    if (mode == DesktopLyricsSettings.PRONOUNCE_FREE && korean) inHangul(lines, result) else result.lines,
                )
            }
            LyricsTranslation.RomanizationResult.AlreadyRomanized -> LyricsRomanizationResult.AlreadyRomanized
            LyricsTranslation.RomanizationResult.Unavailable -> LyricsRomanizationResult.Unavailable
        }
    }

    /** The phone's free reading: Google's romanisation of [original], written in Hangul line for line. */
    private fun inHangul(original: List<LyricLine>, result: LyricsTranslation.RomanizationResult.Romanized): List<LyricLine> {
        fun read(romanized: String, source: String): String {
            if (source.any { it in '\uAC00'..'\uD7A3' } && source.none { it in '\u3040'..'\u30FF' || it in '\u4E00'..'\u9FFF' }) {
                return source
            }
            return HangulReading.convert(romanized, source, result.sourceLanguage) ?: romanized
        }
        return result.lines.mapIndexed { index, line ->
            val source = original.getOrNull(index) ?: return@mapIndexed line
            line.copy(
                text = if (line.text.isBlank()) line.text else read(line.text, source.text),
                background = line.background?.let { back ->
                    val sourceBack = source.background?.text.orEmpty()
                    if (back.text.isBlank()) back else back.copy(text = read(back.text, sourceBack))
                },
            )
        }
    }

    override val songMeaningAvailable: StateFlow<Boolean> by lazy {
        combine(DesktopLyricsSettings.claudeApiKey, LyricsTranslation.claudeKeyRejected) { key, rejected ->
            key.isNotBlank() && !rejected
        }.stateIn(scope, SharingStarted.Eagerly, DesktopLyricsSettings.claudeApiKey.value.isNotBlank())
    }

    override suspend fun songMeaning(
        song: Song,
        lines: List<LyricLine>,
        targetLanguageTag: String,
    ): LyricsTranslation.MeaningResult = LyricsTranslation.explain(
        trackId = song.videoId,
        title = song.title,
        artist = song.artist,
        lines = lines,
        targetLanguageTag = targetLanguageTag,
    )

    /** One toast notice with a monotonic id so identical repeat messages still reset the timer. */
    internal data class Notice(val id: Long, val text: String)

    private val noticeSeq = AtomicLong(0L)

    /** The newest notice, for the window overlay to show and clear. */
    val notices = MutableStateFlow<Notice?>(null)

    override fun showMessage(message: String) {
        notices.value = Notice(noticeSeq.incrementAndGet(), message)
    }

    internal fun clearNotice(id: Long) {
        // CAS so a notice shown between the check and the clear is never wiped.
        while (true) {
            val cur = notices.value ?: break
            if (cur.id != id) break
            if (notices.compareAndSet(cur, null)) break
        }
    }

    /** The desktop's signal-chain readout, supplied by the window that has the engine. */
    @Volatile
    var pipelineDialog: (@Composable (onDismiss: () -> Unit) -> Unit)? = null

    @Composable
    override fun AudioPipelineDialog(hazeState: HazeState, isPlaying: Boolean, onDismiss: () -> Unit) {
        pipelineDialog?.invoke(onDismiss)
    }
}

/**
 * The shared player's settings, as flows the desktop window feeds from its own
 * state. What the desktop has no setting for keeps the phone's default.
 */
internal object DesktopPlayerSettings : PlayerSettingsSource {
    private val persistence by lazy { DesktopPersistence() }

    override val animatedCanvas = MutableStateFlow(true)
    override val audioQualityCellular = MutableStateFlow(AudioQuality.LOSSLESS)
    override val audioQualityWifi = MutableStateFlow(AudioQuality.LOSSLESS)
    override val canvasOverCellular = MutableStateFlow(true)
    override val fullBleedArtwork = MutableStateFlow(false)
    override val hideSongStatus = MutableStateFlow(false)
    override val showQueueHistory = MutableStateFlow(false)
    override val hideVolumeBar = MutableStateFlow(false)
    // A desktop window has no status bar to hide.
    override val hideStatusBar = MutableStateFlow(false)
    override val lastPlayerScreen = MutableStateFlow(
        runCatching { LastPlayerScreen.valueOf(persistence.string(KEY_LAST_SCREEN, "MAIN")) }
            .getOrDefault(LastPlayerScreen.MAIN),
    )
    override val playerTheme = MutableStateFlow(PlayerTheme.DEFAULT)
    override val lyricsBlur = MutableStateFlow(false)
    override val lyricsOffsetMs = MutableStateFlow(
        persistence.int(KEY_LYRICS_OFFSET, 0).coerceIn(MIN_LYRICS_OFFSET_MS, MAX_LYRICS_OFFSET_MS),
    )
    override val lyricsSourceOrder = MutableStateFlow<List<LyricsSource>>(LyricsSource.offered)

    // A desktop is never on a metered link as far as this app can tell.
    override val meteredConnection = MutableStateFlow<Boolean?>(false)
    override val preferUsbDac = MutableStateFlow(false)
    override val prioritizeSpotifyCanvas = MutableStateFlow(false)
    override val reduceAnimation = MutableStateFlow(false)
    override val reduceDynamicBlur = MutableStateFlow(false)
    override val showNerdStats = MutableStateFlow(false)
    override val smartAnalysis = MutableStateFlow(SmartAnalysis())
    override val smartFadeEnabled = MutableStateFlow(false)
    override val smartMixInProgress = MutableStateFlow(false)
    override val smartMixBlend = MutableStateFlow<MixBlend?>(null)
    override val smartTransitionWindow = MutableStateFlow<TransitionWindow?>(null)
    override val spotifyCanvasAutoHide = MutableStateFlow(true)
    override val syncedLyrics = MutableStateFlow(true)
    /**
     * KO: Settings' "Translation language", which the shared player never heard of before (it
     * followed Windows' language). Blank follows the app's own language — the picker in Settings,
     * not Windows — in the form the translation endpoints take.
     */
    override val translationLanguage: StateFlow<String> by lazy {
        combine(DesktopTranslationSetting.language, DesktopStrings.language) { stored, _ ->
            stored.ifBlank { translationTargetFor(DesktopStrings.resolvedTag()) }
        }.stateIn(
            CoroutineScope(SupervisorJob() + Dispatchers.Default),
            SharingStarted.Eagerly,
            DesktopTranslationSetting.language.value.ifBlank { translationTargetFor(DesktopStrings.resolvedTag()) },
        )
    }
    override val versionAlignmentInProgress = MutableStateFlow(false)
    override val showTotalDuration = MutableStateFlow(false)
    override val hideLyricsPreview = MutableStateFlow(false)
    // A desktop picks its stream from the Sources list, never a per-network ceiling.
    override val streamCeilingOverride = MutableStateFlow<AudioQuality?>(null)
    override val disableSpotifyCanvas = MutableStateFlow(false)
    override val disableBlendEffects = MutableStateFlow(false)
    override val showBestPart = MutableStateFlow(true)
    override val showListenTogetherButton = MutableStateFlow(false)
    override val automixDetail = MutableStateFlow<String?>(null)
    override val smartMixView = MutableStateFlow<MixTransitionView?>(null)
    override val smartMixProgress = MutableStateFlow(0f)
    override val smartMixPreview = MutableStateFlow<MixTransitionView?>(null)

    // KO: the phone's lyric choices, kept by [DesktopLyricsSettings].
    override val lyricsHintsSeen: StateFlow<Set<String>> get() = DesktopLyricsSettings.lyricsHintsSeen
    override val autoClaudeTranslation: StateFlow<Boolean> get() = DesktopLyricsSettings.autoClaudeTranslation
    override val autoTranslationEnabled: StateFlow<Boolean> get() = DesktopLyricsSettings.autoClaudeTranslation
    override fun markLyricsHintSeen(key: String) = DesktopLyricsSettings.markLyricsHintSeen(key)
    override val lyricsSubLineSize: StateFlow<Int> get() = DesktopLyricsSettings.lyricsSubLineSize

    override fun setMixViewOpen(open: Boolean) = Unit

    override fun setLastPlayerScreen(value: LastPlayerScreen) {
        lastPlayerScreen.value = value
        persistence.saveString(KEY_LAST_SCREEN, value.name)
    }

    override fun setLyricsOffsetMs(value: Int) {
        val clamped = value.coerceIn(MIN_LYRICS_OFFSET_MS, MAX_LYRICS_OFFSET_MS)
        lyricsOffsetMs.value = clamped
        persistence.saveInt(KEY_LYRICS_OFFSET, clamped)
    }

    private const val KEY_LAST_SCREEN = "last_player_screen"
    private const val KEY_LYRICS_OFFSET = "lyrics_offset_ms"
}

/** The app language as the translation endpoints take it: the base language, or zh-TW / zh-CN. */
internal fun translationTargetFor(appTag: String): String = when {
    com.music.bitchord.data.LocaleTags.isChineseTag(appTag) -> com.music.bitchord.data.LocaleTags.translationWireTarget(appTag)
    else -> Locale.forLanguageTag(appTag).language.ifBlank { "en" }
}

/** Pure mapper from enumerated [DesktopAudioDevice]s into UI rows with localized system default. */
internal fun buildAudioOutputDevices(
    selected: String,
    devices: List<DesktopAudioDevice>,
    systemDefaultLabel: String,
): List<AudioOutputDevice> = buildList(devices.size + 1) {
    add(
        AudioOutputDevice(
            id = 0,
            name = systemDefaultLabel,
            kind = kindOf(systemDefaultLabel),
            isActive = selected == DesktopAudioDevices.SYSTEM_DEFAULT,
        ),
    )
    devices.forEachIndexed { offset, device ->
        add(
            AudioOutputDevice(
                id = offset + 1,
                name = device.name,
                kind = kindOf(device.name),
                isActive = device.id == selected,
            ),
        )
    }
}

/** Which glyph a mixer gets, from the only thing Java Sound says about it: its name. */
private fun kindOf(name: String): AudioOutputKind {
    val n = name.lowercase(Locale.ROOT)
    return when {
        "bluetooth" in n || "airpods" in n || "buds" in n -> AudioOutputKind.BLUETOOTH
        "usb" in n || "dac" in n -> AudioOutputKind.USB
        "hdmi" in n || "display" in n || "nvidia" in n -> AudioOutputKind.HDMI
        "headphone" in n || "headset" in n -> AudioOutputKind.WIRED
        else -> AudioOutputKind.OTHER
    }
}

private fun DesktopAudioPipeline.toOutputFormat(): OutputFormatUi {
    val depth = when {
        outputIsFloat == true -> "32-bit float"
        outputBytesPerSample != null -> "${outputBytesPerSample * 8}-bit PCM"
        else -> null
    }
    val rate = outputSampleRateHz?.takeIf { it > 0 }
        ?.let { "${"%.1f".format(Locale.ROOT, it / 1000f).removeSuffix(".0")} kHz" }
    return OutputFormatUi(
        summary = listOfNotNull(depth, rate).joinToString(" · "),
    )
}

/** The shared provider a desktop source name refers to, matched on its label. */
internal fun lyricsSourceNamed(name: String): LyricsSource? =
    LyricsSource.entries.firstOrNull { it.label.equals(name, ignoreCase = true) }
        ?: LyricsSource.entries.firstOrNull { it.name.equals(name.replace(' ', '_'), ignoreCase = true) }
