package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.LyricsSource
import com.music.bitchord.data.model.Song
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import java.lang.ref.WeakReference
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.prefs.Preferences

/** Small OS-backed store for desktop state; no Android Context is required. */
class DesktopPersistence internal constructor(
    internal val store: SharedStore,
) {
    /** Shares the process-wide singleton backing store, shared [Json], and memory cache. */
    constructor() : this(SharedStore.default)

    /** Isolated store backed by a specific [Preferences] node (primarily for tests). */
    internal constructor(preferences: Preferences) : this(SharedStore(preferences))

    internal val preferences: Preferences get() = store.preferences

    fun likedIds(): Set<String> = readLines(KEY_LIKED_IDS).toSet()

    fun saveLikedIds(ids: Set<String>) = writeLines(KEY_LIKED_IDS, ids.toList())

    /** Thumbed-down tracks. */
    fun dislikedIds(): Set<String> = readLines(KEY_DISLIKED_IDS).toSet()

    fun saveDislikedIds(ids: Set<String>) = writeLines(KEY_DISLIKED_IDS, ids.toList())

    /** Every lyric database, in the order they are asked. */
    fun lyricsSourceOrder(): List<String> =
        // The phone's rule for a saved order meeting a newer build: hidden sources drop out, a new
        // one slots in beside its declared neighbour.
        LyricsSource.ordered(readNames(DesktopLyricsClient.KEY_LYRICS_ORDER).mapNotNull(::lyricsSourceNamed))
            .map { it.label }

    fun saveLyricsSourceOrder(names: List<String>) =
        saveString(DesktopLyricsClient.KEY_LYRICS_ORDER, names.joinToString(","))

    /** The ticked sources. */
    fun lyricsEnabledSources(): Set<String> {
        val known = DesktopLyricsClient.sources.map { it.name }
        val stored = string(DesktopLyricsClient.KEY_LYRICS_SOURCES, UNSET)
        if (stored == UNSET) return known.toSet()
        val ticked = stored.split(',').map(String::trim).filter(String::isNotBlank).toSet()
        val offered = readNames(DesktopLyricsClient.KEY_LYRICS_SOURCES_SEEN).toSet()
        return ticked + known.filterNot { it in offered }
    }

    fun saveLyricsEnabledSources(names: Set<String>) {
        saveString(DesktopLyricsClient.KEY_LYRICS_SOURCES, names.joinToString(","))
        // Whatever was on screen when this was saved has now been offered, so a source left
        // unticked here is a decision rather than an omission.
        saveString(
            DesktopLyricsClient.KEY_LYRICS_SOURCES_SEEN,
            DesktopLyricsClient.sources.joinToString(",") { it.name },
        )
    }

    private fun readNames(key: String): List<String> =
        string(key, "").split(',').map(String::trim).filter(String::isNotBlank)

    fun history(): List<Song> = readSongs(KEY_HISTORY)

    fun saveHistory(songs: List<Song>) = writeSongs(KEY_HISTORY, songs.take(MAX_HISTORY))

    fun queue(): List<Song> = readSongs(KEY_QUEUE)

    fun saveQueue(songs: List<Song>) = writeSongs(KEY_QUEUE, songs.take(MAX_QUEUE))

    /** Tracks pinned to YouTube's own upload — see [DesktopOriginalVersion]. */
    internal fun originalVersionIds(): Set<String> = readLines(KEY_ORIGINAL_VERSIONS).toSet()

    internal fun saveOriginalVersionIds(ids: Set<String>) = writeLines(KEY_ORIGINAL_VERSIONS, ids.toList())

    fun downloads(): List<Song> = readSongs(KEY_DOWNLOADS)

    fun saveDownloads(songs: List<Song>) = writeSongs(KEY_DOWNLOADS, songs)

    fun playlists(): List<DesktopPlaylist> = readLines(KEY_PLAYLISTS).mapNotNull(::decodePlaylist)

    fun savePlaylists(playlists: List<DesktopPlaylist>) = writeLines(KEY_PLAYLISTS, playlists.map(DesktopPlaylist::toPreferenceLine))

    fun boolean(key: String, default: Boolean): Boolean = store.readBoolean(key, default)

    fun saveBoolean(key: String, value: Boolean) = store.writeBoolean(key, value)

    fun int(key: String, default: Int): Int = store.readInt(key, default)

    fun saveInt(key: String, value: Int) = store.writeInt(key, value)

    fun float(key: String, default: Float): Float = store.readFloat(key, default)

    fun saveFloat(key: String, value: Float) = store.writeFloat(key, value)

    fun sourceEnabled(sourceId: String): Boolean = boolean("source_${sourceId}_enabled", true)

    fun saveSourceEnabled(sourceId: String, enabled: Boolean) =
        saveBoolean("source_${sourceId}_enabled", enabled)

    /** The source list is the desktop equivalent of Android's encrypted SourceRegistry state. */
    internal fun sourceConfigs(): List<DesktopSourceConfig> {
        val protected = store.readChunked(KEY_SOURCE_CONFIGS_PROTECTED)
        val legacy = store.readChunked(KEY_SOURCE_CONFIGS)
        val raw = if (protected != null) {
            runCatching { Base64.getDecoder().decode(protected) }.getOrNull()
                ?.let(DesktopWindowsCrypto::unprotect)
                ?.toString(StandardCharsets.UTF_8)
        } else {
            legacy
        }
        val stored = raw?.let(::decodeStoredSources)
        // Something is stored and could not be read.
        if ((raw != null || protected != null) && stored == null) {
            DesktopTrackLog.log("stored sources could not be read; leaving them untouched")
            return listOf(
                DesktopSourceConfig("youtube", DesktopSourceKind.YOUTUBE),
            )
        }
        // A build-seeded module index is no longer carried, and the one this app used to ship has
        // been withdrawn — it answers HTTP 404 now.
        val initial = (stored ?: migrateLegacySources())
            .filterNot { it.kind == DesktopSourceKind.MODULE }
        val withBuiltIns = initial.toMutableList().apply {
            if (none { it.kind == DesktopSourceKind.YOUTUBE }) {
                add(DesktopSourceConfig("youtube", DesktopSourceKind.YOUTUBE))
            }
            // KO: off until the listener turns them on and passes the broker's check, as on the phone.
            if (none { it.kind == DesktopSourceKind.TIDAL }) add(DesktopSourceConfig("tidal", DesktopSourceKind.TIDAL, enabled = false))
            if (none { it.kind == DesktopSourceKind.QOBUZ }) add(DesktopSourceConfig("qobuz", DesktopSourceKind.QOBUZ, enabled = false))
        }

        // YouTube remains the non-removable catalogue fallback, matching the Android source
        // registry.
        val normalized = withBuiltIns.map {
            if (it.kind == DesktopSourceKind.YOUTUBE && !it.enabled) it.copy(enabled = true) else it
        }.inSourceOrder()
        if (stored == null || normalized != stored || (DesktopPlatform.isWindows && protected == null)) {
            saveSourceConfigs(normalized)
            if (DesktopPlatform.isWindows && stored == null) {
                store.removeChunked(KEY_MODULE_INDEX_URL)
            }
        }
        return normalized
    }

    internal fun decodeStoredSources(raw: String): List<DesktopSourceConfig>? =
        runCatching {
            sharedJson.parseToJsonElement(raw).jsonArray.mapNotNull { element ->
                runCatching { sharedJson.decodeFromJsonElement<DesktopSourceConfig>(element) }.getOrNull()
            }
        }.getOrNull()

    internal fun saveSourceConfigs(configs: List<DesktopSourceConfig>) {
        val normalized = configs.map { config ->
            if (config.kind == DesktopSourceKind.ADDON) {
                config.copy(baseUrl = DesktopAddonClient.normalizeBase(config.baseUrl))
            } else {
                config
            }
        }
        val raw = sharedJson.encodeToString(normalized)
        if (DesktopPlatform.isWindows) {
            val sealed = DesktopWindowsCrypto.protect(raw.toByteArray(StandardCharsets.UTF_8))
                ?: error("Windows could not protect the configured source credentials")
            store.writeChunked(
                KEY_SOURCE_CONFIGS_PROTECTED,
                Base64.getEncoder().encodeToString(sealed),
            )
            store.removeChunked(KEY_SOURCE_CONFIGS)
        } else {
            store.writeChunked(KEY_SOURCE_CONFIGS, raw)
        }
    }

    /** The stream ceiling in force. */
    internal fun audioQuality(): DesktopAudioQuality =
        DesktopAudioQuality.stored(
            store.readRaw(KEY_AUDIO_QUALITY),
            hasFourRungs = store.readBoolean(KEY_AUDIO_QUALITY_RUNGS, false),
        )

    internal fun saveAudioQuality(value: DesktopAudioQuality) {
        store.writeRaw(KEY_AUDIO_QUALITY, value.name)
        store.writeBoolean(KEY_AUDIO_QUALITY_RUNGS, true)
    }

    fun string(key: String, default: String = ""): String =
        store.readChunked(key) ?: default

    fun readString(key: String, default: String = ""): String = string(key, default)

    fun saveString(key: String, value: String) = store.writeChunked(key, value)

    /** Persists [value] immediately (memory cache + synchronous OS flush). */
    fun saveStringNow(key: String, value: String) {
        store.writeChunked(key, value)
        store.flushNow()
    }

    /** Removes a chunked string entry from cache and backing store. */
    internal fun removeString(key: String) = store.removeChunked(key)

    /**
     * Reads a secret string stored under [key]. On Windows, values protected with DPAPI carry
     * [DesktopSecretStore.DPAPI_PREFIX]; when a legacy plaintext value is encountered on Windows,
     * it is returned and transparently re-saved in DPAPI-protected form (leaving the existing
     * stored value intact if DPAPI is unavailable).
     */
    internal fun readSecret(
        key: String,
        isWindows: Boolean = DesktopPlatform.isWindows,
        protect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::protect,
        unprotect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::unprotect,
    ): String? {
        val stored = store.readChunked(key)?.takeIf { it.isNotEmpty() } ?: return null
        val result = DesktopSecretStore.unsealFromWindows(stored, isWindows = isWindows, unprotect = unprotect)
        val plain = result.value ?: return null
        if (result.needsMigration) {
            val sealed = DesktopSecretStore.sealForWindows(plain, isWindows = isWindows, protect = protect)
            if (sealed != null) {
                store.writeChunked(key, sealed)
            } else {
                DesktopTrackLog.log("DPAPI unavailable while migrating secret '$key'; keeping stored value untouched")
            }
        }
        return plain
    }

    /**
     * Saves a secret string under [key]. An empty [value] clears the entry. On Windows, encrypts
     * via DPAPI first; if DPAPI fails, preserves any existing credential and returns false.
     */
    internal fun saveSecret(
        key: String,
        value: String,
        isWindows: Boolean = DesktopPlatform.isWindows,
        protect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::protect,
    ): Boolean {
        if (value.isEmpty()) {
            store.removeChunked(key)
            return true
        }
        val sealed = DesktopSecretStore.sealForWindows(value, isWindows = isWindows, protect = protect)
        if (sealed == null) {
            DesktopTrackLog.log("DPAPI protect failed for '$key'; existing credential preserved")
            return false
        }
        store.writeChunked(key, sealed)
        return true
    }

    /** Drains all queued writes and flushes the backing store synchronously. */
    fun flushNow() = store.flushNow()

    /** A configured module index, when one is still set up. */
    fun moduleIndexUrl(): String =
        sourceConfigs().firstOrNull { it.kind == DesktopSourceKind.CUSTOM_MODULE }?.baseUrl.orEmpty()

    /** The single module URL older desktop builds stored, as a source entry. */
    private fun migrateLegacySources(): List<DesktopSourceConfig> {
        val legacyUrl = string(KEY_MODULE_INDEX_URL).trim()
        if (legacyUrl.isBlank()) return emptyList()
        return listOf(
            DesktopSourceConfig(
                id = "custom-module",
                kind = DesktopSourceKind.CUSTOM_MODULE,
                baseUrl = legacyUrl,
                enabled = sourceEnabled("module"),
            ),
        )
    }

    private fun readSongs(key: String): List<Song> = readLines(key).mapNotNull(::decodeSong)

    private fun writeSongs(key: String, songs: List<Song>) =
        writeLines(key, songs.map(::encodeSong))

    private fun readLines(key: String): List<String> =
        store.readChunked(key).orEmpty()
            .split('\n')
            .filter(String::isNotBlank)

    private fun writeLines(key: String, lines: List<String>) =
        store.writeChunked(key, lines.joinToString("\n"))

    private fun encodeSong(song: Song): String = listOf(
        song.videoId,
        song.title,
        song.artist,
        song.thumbnailUrl.orEmpty(),
        song.durationText.orEmpty(),
        song.artistId.orEmpty(),
        song.albumId.orEmpty(),
        song.albumName.orEmpty(),
        song.localUri.orEmpty(),
        song.localPath.orEmpty(),
        song.isVideo.toString(),
        song.isVideoOrigin.toString(),
        song.setVideoId.orEmpty(),
        song.fromAutoplay.toString(),
        song.localDateAddedSeconds?.toString().orEmpty(),
        song.localDateModifiedSeconds?.toString().orEmpty(),
        song.sourceQuality.orEmpty(),
        song.isExplicit?.toString().orEmpty(),
    ).joinToString(DELIMITER, transform = ::encode)

    private fun decodeSong(value: String): Song? {
        val fields = value.split(DELIMITER).map(::decode)
        if (fields.size < 10 || fields[0].isBlank()) return null
        val isVideo = fields.getOrNull(10)?.toBooleanStrictOrNull() ?: false
        return Song(
            videoId = fields[0],
            title = fields[1],
            artist = fields[2],
            thumbnailUrl = fields[3].ifBlank { null },
            durationText = fields[4].ifBlank { null },
            artistId = fields[5].ifBlank { null },
            albumId = fields[6].ifBlank { null },
            albumName = fields[7].ifBlank { null },
            localUri = fields[8].ifBlank { null },
            localPath = fields[9].ifBlank { null },
            isVideo = isVideo,
            isVideoOrigin = fields.getOrNull(11)?.toBooleanStrictOrNull() ?: isVideo,
            setVideoId = fields.getOrNull(12)?.ifBlank { null },
            fromAutoplay = fields.getOrNull(13)?.toBooleanStrictOrNull() ?: false,
            localDateAddedSeconds = fields.getOrNull(14)?.toLongOrNull(),
            localDateModifiedSeconds = fields.getOrNull(15)?.toLongOrNull(),
            sourceQuality = fields.getOrNull(16)?.ifBlank { null },
            isExplicit = fields.getOrNull(17)?.toBooleanStrictOrNull(),
        )
    }

    private fun decodePlaylist(value: String): DesktopPlaylist? {
        val fields = value.split(PLAYLIST_DELIMITER)
        if (fields.size < 3) return null
        val id = decode(fields[0]).ifBlank { return null }
        val title = decode(fields[1]).ifBlank { return null }
        val songs = fields[2].split(SONG_DELIMITER).filter(String::isNotBlank).mapNotNull(::decodeSong)
        return DesktopPlaylist(id, title, songs)
    }

    private fun encode(value: String): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(value.toByteArray(StandardCharsets.UTF_8))

    private fun decode(value: String): String =
        runCatching { String(Base64.getUrlDecoder().decode(value), StandardCharsets.UTF_8) }.getOrDefault("")

    /**
     * Thread-safe in-memory cache and serialized async IO writer backing [DesktopPersistence].
     * Reads hit memory immediately after first load; writes update memory immediately and offload
     * OS Preferences mutations + flush to a debounced serialized [Dispatchers.IO] worker.
     */
    internal class SharedStore(
        val preferences: Preferences,
    ) {
        private object NullSentinel

        private val chunkedCache = ConcurrentHashMap<String, Any>()
        private val rawCache = ConcurrentHashMap<String, Any>()

        private val queueLock = Any()
        private val ioLock = Any()
        private val pendingOps = LinkedHashMap<String, () -> Unit>()
        private var flushJob: Job? = null

        init {
            registerStore(this)
        }

        fun readChunked(key: String): String? {
            val cached = chunkedCache.computeIfAbsent(key) {
                DesktopPreferenceChunks.read(preferences, key) ?: NullSentinel
            }
            return cached as? String
        }

        fun writeChunked(key: String, value: String) {
            val clean = DesktopPreferenceChunks.sanitize(value)
            chunkedCache[key] = clean
            enqueue("chunk:$key") {
                DesktopPreferenceChunks.writeWithoutFlush(preferences, key, clean)
            }
        }

        fun removeChunked(key: String) {
            chunkedCache[key] = NullSentinel
            enqueue("chunk:$key") {
                DesktopPreferenceChunks.removeWithoutFlush(preferences, key)
            }
        }

        fun readRaw(key: String): String? {
            val cached = rawCache.computeIfAbsent(key) {
                preferences.get(key, null) ?: NullSentinel
            }
            return cached as? String
        }

        fun writeRaw(key: String, value: String) {
            rawCache[key] = value
            enqueue("raw:$key") {
                preferences.put(key, value)
            }
        }

        fun readBoolean(key: String, default: Boolean): Boolean {
            val raw = readRaw(key) ?: return default
            return when {
                raw.equals("true", ignoreCase = true) -> true
                raw.equals("false", ignoreCase = true) -> false
                else -> default
            }
        }

        fun writeBoolean(key: String, value: Boolean) {
            rawCache[key] = value.toString()
            enqueue("raw:$key") {
                preferences.putBoolean(key, value)
            }
        }

        fun readInt(key: String, default: Int): Int =
            readRaw(key)?.toIntOrNull() ?: default

        fun writeInt(key: String, value: Int) {
            rawCache[key] = value.toString()
            enqueue("raw:$key") {
                preferences.putInt(key, value)
            }
        }

        fun readFloat(key: String, default: Float): Float =
            readRaw(key)?.toFloatOrNull() ?: default

        fun writeFloat(key: String, value: Float) {
            rawCache[key] = value.toString()
            enqueue("raw:$key") {
                preferences.putFloat(key, value)
            }
        }

        /** Synchronously drains pending writes and flushes [preferences]. */
        fun flushNow() {
            synchronized(ioLock) {
                while (true) {
                    val ops = synchronized(queueLock) {
                        flushJob?.cancel()
                        flushJob = null
                        if (pendingOps.isEmpty()) {
                            null
                        } else {
                            pendingOps.values.toList().also { pendingOps.clear() }
                        }
                    } ?: break
                    ops.forEach { op -> runCatching { op() } }
                }
                runCatching { preferences.flush() }
            }
        }

        /** Drops cached entries without touching persisted values (for testing cold reads). */
        internal fun clearMemoryCache() {
            chunkedCache.clear()
            rawCache.clear()
        }

        private fun enqueue(slot: String, op: () -> Unit) {
            synchronized(queueLock) {
                pendingOps[slot] = op
                if (flushJob?.isActive != true) {
                    flushJob = ioScope.launch {
                        delay(FLUSH_DEBOUNCE_MS)
                        drainOnce()
                    }
                }
            }
        }

        private fun drainOnce() {
            synchronized(ioLock) {
                val ops = synchronized(queueLock) {
                    flushJob = null
                    if (pendingOps.isEmpty()) return
                    pendingOps.values.toList().also { pendingOps.clear() }
                }
                ops.forEach { op -> runCatching { op() } }
                runCatching { preferences.flush() }
            }
        }

        companion object {
            private const val FLUSH_DEBOUNCE_MS = 120L

            @OptIn(ExperimentalCoroutinesApi::class)
            private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))
            private val storesLock = Any()
            private val liveStores = mutableListOf<WeakReference<SharedStore>>()

            val default: SharedStore by lazy {
                SharedStore(Preferences.userRoot().node("com.music.bitchord.desktop"))
            }

            init {
                runCatching {
                    Runtime.getRuntime().addShutdownHook(
                        Thread(
                            {
                                try {
                                    flushAllNow()
                                } catch (_: LinkageError) {
                                    // Gradle's test worker URLClassLoader may already be closing at VM exit.
                                }
                            },
                            "griffin-persistence-flush",
                        ),
                    )
                }
            }

            private fun registerStore(store: SharedStore) {
                synchronized(storesLock) {
                    liveStores.removeAll { it.get() == null }
                    liveStores.add(WeakReference(store))
                }
            }

            fun flushAllNow() {
                val snapshot = synchronized(storesLock) {
                    liveStores.removeAll { it.get() == null }
                    liveStores.mapNotNull { it.get() }
                }
                snapshot.forEach { runCatching { it.flushNow() } }
            }
        }
    }

    internal companion object {
        /** Shared process-wide [Json] instance for desktop persistence codecs. */
        internal val sharedJson: Json = Json {
            ignoreUnknownKeys = true
            encodeDefaults = true
        }

        /** Convenience singleton wrapper sharing [SharedStore.default]. */
        val shared: DesktopPersistence by lazy { DesktopPersistence(SharedStore.default) }

        /** Flushes all active persistence stores synchronously. */
        fun flushAllNow() = SharedStore.flushAllNow()

        /**
         * Distinguishes "never chosen" from "chosen to be empty", which a plain blank string cannot.
         */
        private const val UNSET = "\u0000unset"

        const val KEY_LIKED_IDS = "liked_ids"
        const val KEY_DISLIKED_IDS = "disliked_ids"
        const val KEY_HISTORY = "history"
        const val KEY_QUEUE = "queue"
        const val KEY_DOWNLOADS = "downloads"
        const val KEY_PLAYLISTS = "playlists"
        const val KEY_MODULE_INDEX_URL = "module_index_url"
        private const val KEY_ORIGINAL_VERSIONS = "original_versions"
        private const val KEY_AUDIO_QUALITY = "audio_quality"
        private const val KEY_AUDIO_QUALITY_RUNGS = "audio_quality_rungs"
        const val KEY_SOURCE_CONFIGS = "source_configs"
        const val KEY_SOURCE_CONFIGS_PROTECTED = "source_configs_dpapi_v1"
        const val MAX_HISTORY = 100
        const val MAX_QUEUE = 200
        const val DELIMITER = "|"
        const val PLAYLIST_DELIMITER = "#"
        const val SONG_DELIMITER = ";"
    }
}

data class DesktopPlaylist(
    val id: String = UUID.randomUUID().toString(),
    val title: String,
    val songs: List<Song> = emptyList(),
)

private fun DesktopPlaylist.toPreferenceLine(): String = listOf(
    Base64.getUrlEncoder().withoutPadding().encodeToString(id.toByteArray(StandardCharsets.UTF_8)),
    Base64.getUrlEncoder().withoutPadding().encodeToString(title.toByteArray(StandardCharsets.UTF_8)),
    songs.joinToString(";") { song ->
        listOf(
            song.videoId,
            song.title,
            song.artist,
            song.thumbnailUrl.orEmpty(),
            song.durationText.orEmpty(),
            song.artistId.orEmpty(),
            song.albumId.orEmpty(),
            song.albumName.orEmpty(),
            song.localUri.orEmpty(),
            song.localPath.orEmpty(),
            song.isVideo.toString(),
            song.isVideoOrigin.toString(),
            song.setVideoId.orEmpty(),
            song.fromAutoplay.toString(),
            song.localDateAddedSeconds?.toString().orEmpty(),
            song.localDateModifiedSeconds?.toString().orEmpty(),
            song.sourceQuality.orEmpty(),
            song.isExplicit?.toString().orEmpty(),
        ).joinToString("|", transform = { field ->
            Base64.getUrlEncoder().withoutPadding().encodeToString(field.toByteArray(StandardCharsets.UTF_8))
        })
    },
).joinToString("#")
