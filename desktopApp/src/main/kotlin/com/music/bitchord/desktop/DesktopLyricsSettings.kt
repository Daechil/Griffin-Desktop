package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.LyricsTranslation
import com.music.bitchord.data.lyrics.SongBackgrounds
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.nio.charset.StandardCharsets
import java.nio.file.Path
import java.util.Base64

/**
 * KO: the phone's Korean lyric features, on the desktop — Claude translation (with its key and
 * model), the pronunciation button's mode, furigana's script, the song background lookup, auto
 * translation and the size of the lines under each lyric. The work itself is the phone's own, in
 * shared ([LyricsTranslation], [SongBackgrounds]); this keeps the choices and hands them over.
 *
 * The key is sealed with DPAPI on Windows, as the source list and lossless sessions are. It is never
 * logged, and the desktop has no export or backup that could carry it.
 */
internal object DesktopLyricsSettings {

    const val PRONOUNCE_FREE = "free"
    const val PRONOUNCE_CLAUDE = "claude"
    const val PRONOUNCE_ROMAJI = "romaji"

    private val persistence get() = DesktopPersistence.shared
    private var activeStore: DesktopPersistence = DesktopPersistence.shared
    private var isWindowsProvider: () -> Boolean = { DesktopPlatform.isWindows }
    private var protectFn: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::protect
    private var unprotectFn: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::unprotect

    private val _claudeTranslation = MutableStateFlow(false)
    val claudeTranslation: StateFlow<Boolean> get() = _claudeTranslation

    private val _claudeApiKey = MutableStateFlow("")
    val claudeApiKey: StateFlow<String> get() = _claudeApiKey

    private val _keyPersistError = MutableStateFlow<String?>(null)

    /** Non-null when saving the Claude API key failed (for example, Windows DPAPI returned null). */
    val keyPersistError: StateFlow<String?> get() = _keyPersistError

    private val _claudeModel = MutableStateFlow(LyricsTranslation.CLAUDE_HAIKU)
    val claudeModel: StateFlow<String> get() = _claudeModel

    private val _autoClaudeTranslation = MutableStateFlow(false)
    val autoClaudeTranslation: StateFlow<Boolean> get() = _autoClaudeTranslation

    private val _pronunciationMode = MutableStateFlow(PRONOUNCE_FREE)
    val pronunciationMode: StateFlow<String> get() = _pronunciationMode

    private val _furiganaHangul = MutableStateFlow(false)
    val furiganaHangul: StateFlow<Boolean> get() = _furiganaHangul

    private val _songBackground = MutableStateFlow(false)
    val songBackground: StateFlow<Boolean> get() = _songBackground

    private val _lyricsSubLineSize = MutableStateFlow(1)
    val lyricsSubLineSize: StateFlow<Int> get() = _lyricsSubLineSize

    private val _lyricsHintsSeen = MutableStateFlow<Set<String>>(emptySet())
    val lyricsHintsSeen: StateFlow<Set<String>> get() = _lyricsHintsSeen

    /** Whether Claude would be asked right now: on, with a key it has not refused. */
    val claudeLive: Boolean
        get() = _claudeTranslation.value && LyricsTranslation.claudeKeyUsable && !LyricsTranslation.claudeOverBudget()

    /** Reads what was chosen and hands it to the shared lyric code. Once, at start. */
    fun install(
        store: DesktopPersistence = persistence,
        isWindows: Boolean = DesktopPlatform.isWindows,
        protect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::protect,
        unprotect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::unprotect,
    ) {
        activeStore = store
        isWindowsProvider = { isWindows }
        protectFn = protect
        unprotectFn = unprotect
        _keyPersistError.value = null

        _claudeApiKey.value = readKey(store)
        _claudeTranslation.value = store.boolean(KEY_CLAUDE, false)
        _claudeModel.value = store.string(KEY_MODEL, LyricsTranslation.CLAUDE_HAIKU)
            .takeIf { it == LyricsTranslation.CLAUDE_HAIKU || it == LyricsTranslation.CLAUDE_SONNET }
            ?: LyricsTranslation.CLAUDE_HAIKU
        _autoClaudeTranslation.value = store.boolean(KEY_AUTO, false)
        _pronunciationMode.value = store.string(KEY_PRONOUNCE, PRONOUNCE_FREE)
            .takeIf { it == PRONOUNCE_FREE || it == PRONOUNCE_CLAUDE || it == PRONOUNCE_ROMAJI } ?: PRONOUNCE_FREE
        _furiganaHangul.value = store.boolean(KEY_FURIGANA_HANGUL, false)
        _songBackground.value = store.boolean(KEY_SONG_BACKGROUND, false)
        _lyricsSubLineSize.value = store.int(KEY_SUB_SIZE, 1).coerceIn(0, 2)
        _lyricsHintsSeen.value = store.string(KEY_HINTS, "").split('\n').filter(String::isNotBlank).toSet()

        LyricsTranslation.claudeApiKey = _claudeApiKey.value
        LyricsTranslation.claudeEnabled = _claudeTranslation.value
        LyricsTranslation.claudeModel = _claudeModel.value
        LyricsTranslation.claudeReadingEnabled = _pronunciationMode.value == PRONOUNCE_CLAUDE
        // Paid answers are kept beside the desktop's other data, not in the cache that is trimmed.
        LyricsTranslation.keepDir = keepDir()
        SongBackgrounds.enabled = _songBackground.value

        DesktopClaudeUsage.install(store)
        LyricsTranslation.usageSink = { model, input, output -> DesktopClaudeUsage.record(model, input, output) }
        LyricsTranslation.searchSink = { searches -> DesktopClaudeUsage.recordSearch(searches) }
        LyricsTranslation.claudeOverBudget = { DesktopClaudeUsage.isOverBudget() }
    }

    fun setClaudeTranslation(on: Boolean) {
        _claudeTranslation.value = on
        activeStore.saveBoolean(KEY_CLAUDE, on)
        LyricsTranslation.claudeEnabled = on
    }

    /**
     * Stores [value] as the key (blank clears it). Never logged. Returns `false` and preserves
     * any previously saved key if Windows DPAPI protection fails.
     */
    fun setClaudeApiKey(value: String): Boolean {
        val normalized = value.trim()
        if (!writeKey(normalized)) {
            return false
        }
        _claudeApiKey.value = normalized
        LyricsTranslation.claudeApiKey = normalized
        return true
    }

    fun setClaudeModel(value: String) {
        _claudeModel.value = value
        activeStore.saveString(KEY_MODEL, value)
        LyricsTranslation.claudeModel = value
    }

    fun setAutoClaudeTranslation(on: Boolean) {
        _autoClaudeTranslation.value = on
        activeStore.saveBoolean(KEY_AUTO, on)
    }

    fun setPronunciationMode(value: String) {
        _pronunciationMode.value = value
        activeStore.saveString(KEY_PRONOUNCE, value)
        LyricsTranslation.claudeReadingEnabled = value == PRONOUNCE_CLAUDE
    }

    fun setFuriganaHangul(on: Boolean) {
        _furiganaHangul.value = on
        activeStore.saveBoolean(KEY_FURIGANA_HANGUL, on)
    }

    fun setSongBackground(on: Boolean) {
        _songBackground.value = on
        activeStore.saveBoolean(KEY_SONG_BACKGROUND, on)
        SongBackgrounds.enabled = on
    }

    fun setLyricsSubLineSize(value: Int) {
        val clamped = value.coerceIn(0, 2)
        _lyricsSubLineSize.value = clamped
        activeStore.saveInt(KEY_SUB_SIZE, clamped)
    }

    fun markLyricsHintSeen(key: String) {
        val seen = _lyricsHintsSeen.value + key
        if (seen == _lyricsHintsSeen.value) return
        _lyricsHintsSeen.value = seen
        activeStore.saveString(KEY_HINTS, seen.joinToString("\n"))
    }

    private fun readKey(store: DesktopPersistence): String {
        val stored = store.string(KEY_API_KEY, "").takeIf(String::isNotBlank) ?: return ""
        if (!isWindowsProvider()) return stored
        val payload = stored.removePrefix(DesktopSecretStore.DPAPI_PREFIX)
        return runCatching { Base64.getDecoder().decode(payload) }.getOrNull()
            ?.let(unprotectFn)
            ?.toString(StandardCharsets.UTF_8)
            .orEmpty()
    }

    private fun writeKey(key: String): Boolean {
        if (key.isEmpty()) {
            activeStore.removeString(KEY_API_KEY)
            _keyPersistError.value = null
            return true
        }
        if (!isWindowsProvider()) {
            activeStore.saveString(KEY_API_KEY, key)
            _keyPersistError.value = null
            return true
        }
        val sealed = protectFn(key.toByteArray(StandardCharsets.UTF_8))
            ?.let(Base64.getEncoder()::encodeToString)
        if (sealed == null) {
            val message = "lyrics: Windows DPAPI protect failed for Claude API key; existing key preserved"
            DesktopTrackLog.log(message)
            _keyPersistError.value = message
            return false
        }
        activeStore.saveString(KEY_API_KEY, sealed)
        _keyPersistError.value = null
        return true
    }

    private fun keepDir(): java.io.File = resolveKeepDir()

    internal fun resolveKeepDir(
        isWindows: Boolean = isWindowsProvider(),
        env: (String) -> String? = System::getenv,
        userHome: Path = Path.of(System.getProperty("user.home")),
    ): java.io.File {
        val legacyBase = env("XDG_DATA_HOME")?.takeIf(String::isNotBlank)?.let { Path.of(it) }
            ?: userHome.resolve(".local").resolve("share")
        val legacy = legacyBase.resolve("bitchord").resolve("lyrics")
        val target = if (isWindows) {
            val localAppData = env("LOCALAPPDATA")?.takeIf(String::isNotBlank)?.let { Path.of(it) }
                ?: userHome.resolve("AppData").resolve("Local")
            localAppData.resolve("Griffin").resolve("lyrics")
        } else {
            legacy
        }
        if (isWindows && target != legacy &&
            DesktopMediaCache.hasNonEmptyContent(legacy) &&
            !DesktopMediaCache.hasNonEmptyContent(target)
        ) {
            if (!DesktopMediaCache.migrateDirectoryContents(legacy, target)) {
                return legacy.toFile().apply { mkdirs() }
            }
        }
        return target.toFile().apply { mkdirs() }
    }

    private const val KEY_CLAUDE = "ko_claude_translation"
    private const val KEY_API_KEY = "ko_claude_api_key"
    private const val KEY_MODEL = "ko_claude_model"
    private const val KEY_AUTO = "ko_auto_claude_translation"
    private const val KEY_PRONOUNCE = "ko_pronunciation_mode"
    private const val KEY_FURIGANA_HANGUL = "ko_furigana_hangul"
    private const val KEY_SONG_BACKGROUND = "ko_song_background"
    private const val KEY_SUB_SIZE = "ko_lyrics_sub_size"
    private const val KEY_HINTS = "ko_lyrics_hints_seen"
}
