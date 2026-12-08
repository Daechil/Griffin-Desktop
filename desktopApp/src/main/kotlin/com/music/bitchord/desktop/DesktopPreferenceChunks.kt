package com.music.bitchord.desktop

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.prefs.Preferences

/** Reads and writes one logical value as numbered chunks. */
internal object DesktopPreferenceChunks {

    /**
     * Half the platform limit, so a chunk stays clear of it however the value is encoded on the way
     * to disk.
     */
    private const val CHUNK_SIZE = Preferences.MAX_VALUE_LENGTH / 2
    private const val FLUSH_DEBOUNCE_MS = 120L

    @OptIn(ExperimentalCoroutinesApi::class)
    private val flushScope = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))
    private val flushLock = Any()
    private val dirtyNodes = LinkedHashSet<Preferences>()
    private var flushJob: Job? = null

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
                    "griffin-prefs-chunk-flush",
                ),
            )
        }
    }

    /** The stored value, or null when nothing is stored under [key]. */
    fun read(preferences: Preferences, key: String): String? {
        val first = preferences.get("$key.0", null)
            // A value written before this was chunked is still readable.
            ?: return preferences.get(key, null)
        return buildString {
            append(first)
            var index = 1
            while (true) {
                val chunk = preferences.get("$key.$index", null) ?: break
                append(chunk)
                index++
            }
        }
    }

    /** Replaces what is stored under [key], queueing the OS flush on a serialized IO worker. */
    fun write(preferences: Preferences, key: String, value: String) {
        writeWithoutFlush(preferences, key, value)
        scheduleFlush(preferences)
    }

    /** Writes chunks to [preferences] immediately without triggering an OS flush. */
    internal fun writeWithoutFlush(preferences: Preferences, key: String, value: String) {
        val chunks = sanitize(value).chunked(CHUNK_SIZE).ifEmpty { listOf("") }
        chunks.forEachIndexed { index, chunk -> preferences.put("$key.$index", chunk) }
        // Now that the value is readable in its new form, retire the old one: the unchunked key,
        // and any chunks left over from a longer value.
        preferences.remove(key)
        var index = chunks.size
        while (preferences.get("$key.$index", null) != null) {
            preferences.remove("$key.$index")
            index++
        }
    }

    /** Removes both legacy and chunked forms of one logical value. */
    fun remove(preferences: Preferences, key: String) {
        removeWithoutFlush(preferences, key)
        scheduleFlush(preferences)
    }

    /** Removes both legacy and chunked forms without triggering an OS flush. */
    internal fun removeWithoutFlush(preferences: Preferences, key: String) {
        preferences.remove(key)
        var index = 0
        while (preferences.get("$key.$index", null) != null) {
            preferences.remove("$key.$index")
            index++
        }
    }

    /** Schedules a debounced background flush for [preferences] on a serialized IO worker. */
    internal fun scheduleFlush(preferences: Preferences) {
        synchronized(flushLock) {
            dirtyNodes.add(preferences)
            if (flushJob?.isActive != true) {
                flushJob = flushScope.launch {
                    delay(FLUSH_DEBOUNCE_MS)
                    drainPendingFlushes()
                }
            }
        }
    }

    /** Immediately flushes [preferences] synchronously on the caller thread. */
    internal fun flushNow(preferences: Preferences) {
        synchronized(flushLock) { dirtyNodes.remove(preferences) }
        runCatching { preferences.flush() }
    }

    /** Flushes every queued node synchronously (used on JVM shutdown and in tests). */
    internal fun flushAllNow() {
        val batch = synchronized(flushLock) {
            flushJob?.cancel()
            flushJob = null
            if (dirtyNodes.isEmpty()) return
            java.util.ArrayList(dirtyNodes).also { dirtyNodes.clear() }
        }
        batch.forEach { prefs -> runCatching { prefs.flush() } }
    }

    private fun drainPendingFlushes() {
        val batch = synchronized(flushLock) {
            flushJob = null
            if (dirtyNodes.isEmpty()) return
            java.util.ArrayList(dirtyNodes).also { dirtyNodes.clear() }
        }
        batch.forEach { prefs -> runCatching { prefs.flush() } }
    }

    /** Drops the characters XML cannot carry, because the backing store is XML. */
    internal fun sanitize(value: String): String {
        // XML 1.0 allows tab, newline and carriage return out of the C0 block, and nothing else
        // below 0x20.
        if (value.none { it < ' ' && it != '\t' && it != '\n' && it != '\r' }) return value
        return value.filterNot { it < ' ' && it != '\t' && it != '\n' && it != '\r' }
    }
}
