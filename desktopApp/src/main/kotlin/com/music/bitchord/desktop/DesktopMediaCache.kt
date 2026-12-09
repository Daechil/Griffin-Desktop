package com.music.bitchord.desktop

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/**
 * The media this app keeps on disk so it is not fetched twice — motion-artwork clips today.
 *
 * Android bounds the same thing with `AudioCache`'s LRU evictor and a limit the Storage settings
 * set. Desktop's audio is demuxed straight from the source by FFmpeg rather than written through a
 * cache, so what accumulates here is the clips, which loop dozens of times behind one track and
 * without this were re-downloaded on every loop.
 */
internal object DesktopMediaCache {

    private val defaultDirectory: Path by lazy { resolveBaseDirectory() }

    @Volatile
    private var directoryOverride: Path? = null

    /** Root directory under which isolated cache subdirectories live, created on first use. */
    val directory: Path
        get() = directoryOverride ?: defaultDirectory

    /** Motion-artwork clips managed by [clear] and [trim]. */
    val canvasDir: Path
        get() = subdir(SUBDIR_CANVAS)

    /** InnerTubeX resolver state files, isolated from media cache eviction. */
    val innerTubeXDir: Path
        get() = subdir(SUBDIR_INNERTUBEX)

    /** Cached lyric translations, isolated from media cache eviction. */
    val lyricsCacheDir: Path
        get() = subdir(SUBDIR_LYRICS_CACHE)

    /** Cached track/album artwork for Coil disk cache, isolated from playback clips. */
    val imageCacheDir: Path
        get() = subdir(SUBDIR_IMAGES)

    @OptIn(ExperimentalCoroutinesApi::class)
    private val ioDispatcher = Dispatchers.IO.limitedParallelism(1)
    private val ioScope = CoroutineScope(SupervisorJob() + ioDispatcher)

    private val known = ConcurrentHashMap<String, Path>()

    /** The cached file for [url], or null when nothing has been kept for it. */
    fun existing(url: String, extension: String): Path? {
        val target = pathFor(url, extension)
        return target.takeIf { Files.isReadable(it) && runCatching { Files.size(it) > 0 }.getOrDefault(false) }
    }

    /** Where [url] would be written inside [canvasDir], whether or not it has been. */
    fun pathFor(url: String, extension: String): Path {
        val dir = canvasDir
        return known.getOrPut("$dir|$url|$extension") { dir.resolve("${digest(url)}.$extension") }
    }

    /** What the media cache ([canvasDir]) is currently holding, in bytes. */
    fun sizeBytes(): Long = files().sumOf { runCatching { Files.size(it) }.getOrDefault(0L) }

    /** Everything in [canvasDir], thrown away. Isolated sibling subdirectories are untouched. */
    fun clear(): Long {
        val freed = sizeBytes()
        files().forEach { runCatching { Files.deleteIfExists(it) } }
        known.clear()
        return freed
    }

    /** Offloads [clear] onto [Dispatchers.IO] so UI clicks never block on file deletions. */
    suspend fun clearAsync(): Long = withContext(ioDispatcher) { clear() }

    /**
     * Drops the least recently used files in [canvasDir] until the cache fits inside the configured limit.
     *
     * Called after a write rather than on a timer: the only moment the cache can be over its limit
     * is just after something was added to it.
     */
    fun trim() {
        trim(limitBytes())
    }

    internal fun trim(limit: Long) {
        var total = sizeBytes()
        if (total <= limit) return
        files()
            .sortedBy { path ->
                runCatching {
                    Files.readAttributes(path, BasicFileAttributes::class.java).lastAccessTime().toMillis()
                }.getOrDefault(0L)
            }
            .forEach { path ->
                if (total <= limit) return
                val size = runCatching { Files.size(path) }.getOrDefault(0L)
                if (runCatching { Files.deleteIfExists(path) }.getOrDefault(false)) total -= size
            }
    }

    /** The cap the Storage settings set, in bytes. */
    fun limitBytes(): Long =
        DesktopPersistence().int(KEY_CACHE_LIMIT_MB, DEFAULT_LIMIT_MB).toLong() * 1024 * 1024

    fun setLimitMb(megabytes: Int) {
        DesktopPersistence().saveInt(KEY_CACHE_LIMIT_MB, megabytes.coerceIn(MIN_LIMIT_MB, MAX_LIMIT_MB))
        ioScope.launch { trim() }
    }

    /** Persists the new cap and trims evicted files on [Dispatchers.IO]. */
    suspend fun setLimitMbAsync(megabytes: Int) = withContext(ioDispatcher) {
        DesktopPersistence().saveInt(KEY_CACHE_LIMIT_MB, megabytes.coerceIn(MIN_LIMIT_MB, MAX_LIMIT_MB))
        trim()
    }

    fun limitMb(): Int = DesktopPersistence().int(KEY_CACHE_LIMIT_MB, DEFAULT_LIMIT_MB)

    internal fun overrideDirectoryForTest(root: Path?) {
        directoryOverride = root?.also { runCatching { Files.createDirectories(it) } }
        known.clear()
    }

    internal fun resolveBaseDirectory(
        isWindows: Boolean = DesktopPlatform.isWindows,
        env: (String) -> String? = System::getenv,
        userHome: Path = Path.of(System.getProperty("user.home")),
    ): Path {
        val legacyBase = env("XDG_CACHE_HOME")?.takeIf(String::isNotBlank)?.let { Path.of(it) }
            ?: userHome.resolve(".cache")
        val legacy = legacyBase.resolve("bitchord").resolve("media")
        val target = if (isWindows) {
            val localAppData = env("LOCALAPPDATA")?.takeIf(String::isNotBlank)?.let { Path.of(it) }
                ?: userHome.resolve("AppData").resolve("Local")
            localAppData.resolve("Griffin").resolve("media")
        } else {
            legacy
        }
        if (isWindows && target != legacy && hasNonEmptyContent(legacy) && !hasNonEmptyContent(target)) {
            if (!migrateDirectoryContents(legacy, target)) {
                runCatching { Files.createDirectories(legacy) }
                return legacy
            }
        }
        runCatching { Files.createDirectories(target) }
        return target
    }

    internal fun hasNonEmptyContent(dir: Path): Boolean = runCatching {
        if (!Files.isDirectory(dir)) return@runCatching false
        Files.list(dir).use { it.findAny().isPresent }
    }.getOrDefault(false)

    internal fun migrateDirectoryContents(source: Path, target: Path): Boolean = runCatching {
        Files.createDirectories(target)
        Files.walk(source).use { stream ->
            val entries = stream.toList()
            for (entry in entries) {
                if (entry == source) continue
                val relative = source.relativize(entry)
                val destination = target.resolve(relative)
                if (Files.isDirectory(entry)) {
                    Files.createDirectories(destination)
                } else if (Files.isRegularFile(entry) && !Files.exists(destination)) {
                    destination.parent?.let { Files.createDirectories(it) }
                    Files.copy(entry, destination)
                }
            }
        }
        true
    }.getOrDefault(false)

    private fun subdir(name: String): Path =
        directory.resolve(name).also { runCatching { Files.createDirectories(it) } }

    private fun files(): List<Path> = runCatching {
        Files.list(canvasDir).use { stream ->
            stream.filter(Files::isRegularFile).toList()
        }
    }.getOrDefault(emptyList())

    private fun digest(url: String): String = MessageDigest.getInstance("SHA-256")
        .digest(url.toByteArray())
        .joinToString("") { "%02x".format(it) }
        .take(32)

    internal const val SUBDIR_CANVAS = "canvas"
    internal const val SUBDIR_INNERTUBEX = "innertubex"
    internal const val SUBDIR_LYRICS_CACHE = "lyrics-cache"
    internal const val SUBDIR_IMAGES = "images"

    internal const val KEY_CACHE_LIMIT_MB = "media_cache_limit_mb"

    /** Small on purpose: a clip is a few seconds of video, not a library. */
    internal const val DEFAULT_LIMIT_MB = 512
    internal const val MIN_LIMIT_MB = 128
    internal const val MAX_LIMIT_MB = 10 * 1024

    /** Past this the Storage row warns, because it is a noticeable share of a disk. */
    internal const val WARNING_MB = 2048
}

/** Formats a cache size the way the Storage row shows it. */
internal fun formatCacheSize(megabytes: Int): String =
    if (megabytes >= 1024) {
        val gigabytes = megabytes / 1024.0
        if (gigabytes % 1.0 == 0.0) "${gigabytes.toInt()} GB" else "%.1f GB".format(gigabytes)
    } else {
        "$megabytes MB"
    }
