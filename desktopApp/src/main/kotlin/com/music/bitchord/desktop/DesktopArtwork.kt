package com.music.bitchord.desktop

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.decodeToImageBitmap
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.layout.ContentScale
import com.music.bitchord.data.Http
import com.music.bitchord.data.model.artworkAt
import com.music.bitchord.data.runCatchingCancellable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resume

/**
 * Memory-bounded artwork store with synchronous [peek] and reference-counted in-flight
 * coalescing so multiple rows requesting the same URL share a single fetch and cancelling one
 * waiter does not abort the download for remaining waiters.
 */
internal class DesktopArtworkStore<V : Any>(
    budgetBytes: Long,
    sizeOf: (V) -> Long,
    private val scope: CoroutineScope,
    private val fetch: suspend (String) -> V?,
) {
    private class InFlightEntry<V>(
        val deferred: Deferred<V?>,
        var waiters: Int = 1,
    )

    private val images = DesktopByteBudgetLru<V>(budgetBytes, sizeOf)
    private val inFlight = ConcurrentHashMap<String, InFlightEntry<V>>()

    internal val inFlightCount: Int get() = inFlight.size

    fun peek(url: String?): V? {
        if (url.isNullOrBlank()) return null
        return images.get(url)
    }

    fun clear() = images.clear()

    suspend fun load(url: String?): V? {
        if (url.isNullOrBlank()) return null
        images.get(url)?.let { return it }

        val entry = checkNotNull(
            inFlight.compute(url) { _, existing ->
                if (existing != null && !existing.deferred.isCancelled) {
                    existing.waiters++
                    existing
                } else {
                    lateinit var created: InFlightEntry<V>
                    val deferred = scope.async(start = CoroutineStart.LAZY) {
                        try {
                            images.get(url) ?: runCatchingCancellable { fetch(url) }
                                .getOrNull()
                                ?.also { images.put(url, it) }
                        } finally {
                            inFlight.computeIfPresent(url) { _, current ->
                                if (current === created) null else current
                            }
                        }
                    }
                    created = InFlightEntry(deferred, waiters = 1)
                    created
                }
            },
        )
        entry.deferred.start()

        return try {
            entry.deferred.await()
        } finally {
            var shouldCancel = false
            inFlight.computeIfPresent(url) { _, current ->
                if (current === entry) {
                    current.waiters--
                    if (current.waiters <= 0) {
                        shouldCancel = true
                        null
                    } else {
                        current
                    }
                } else {
                    current
                }
            }
            if (shouldCancel) {
                entry.deferred.cancel()
            }
        }
    }
}

/**
 * Decoded artwork, kept to a budget.
 *
 * It used to be an unbounded map. Every distinct URL a session ever loaded stayed decoded for the
 * life of the process, so browsing Explore and Search for a while was hundreds of megabytes of
 * bitmaps nothing would ever ask for again — which is where the gigabyte people reported was going.
 */
internal object DesktopArtworkCache {

    /**
     * A sixth of the heap, within reason.
     *
     * Derived rather than fixed so the budget still makes sense against whatever `-Xmx` the
     * launcher was given, and clamped at both ends so a small heap still caches something and a
     * large one does not decide it may hold half a gigabyte of thumbnails.
     */
    internal val budgetBytes: Long =
        (Runtime.getRuntime().maxMemory() / 6).coerceIn(32L * 1024 * 1024, 128L * 1024 * 1024)

    private val loadScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** Four bytes a pixel, which is what every format here decodes to. */
    private val store = DesktopArtworkStore<ImageBitmap>(
        budgetBytes = budgetBytes,
        sizeOf = { it.width.toLong() * it.height.toLong() * 4L },
        scope = loadScope,
        fetch = { url ->
            fetchArtworkBytes(url)?.decodeToImageBitmap()
        },
    )

    /** Synchronous memory cache hit check so composables can skip the placeholder frame. */
    fun peek(url: String?): ImageBitmap? = store.peek(url)

    /** Everything held, dropped — what the Storage settings' "Clear image cache" does. */
    fun clear() = store.clear()

    suspend fun load(url: String?): ImageBitmap? = store.load(url)

    internal suspend fun fetchArtworkBytes(
        url: String,
        client: OkHttpClient = Http.transportClient,
    ): ByteArray? {
        if (url.startsWith("file:", ignoreCase = true)) {
            return withContext(Dispatchers.IO) {
                runCatchingCancellable { Files.readAllBytes(Path.of(URI(url))) }.getOrNull()
            }
        }
        val request = runCatching { Request.Builder().url(url).build() }.getOrNull() ?: return null
        return suspendCancellableCoroutine { cont ->
            val call = client.newCall(request)
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (!cont.isActive) return
                        if (call.isCanceled()) {
                            cont.cancel(e)
                        } else {
                            cont.resume(null)
                        }
                    }

                    override fun onResponse(call: Call, response: Response) {
                        try {
                            response.use { res ->
                                if (!res.isSuccessful) {
                                    if (cont.isActive) cont.resume(null)
                                    return
                                }
                                val bytes = res.body.bytes()
                                if (cont.isActive) cont.resume(bytes)
                            }
                        } catch (e: Throwable) {
                            if (!cont.isActive) return
                            if (e is CancellationException || call.isCanceled()) {
                                cont.cancel(e)
                            } else {
                                cont.resume(null)
                            }
                        }
                    }
                },
            )
        }
    }
}

/** Artwork, fetched at the size the surface drawing it actually needs. */
@Composable
fun DesktopArtwork(
    url: String?,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Crop,
    contentDescription: String? = null,
    px: Int? = null,
) {
    val sized = if (px != null) url.artworkAt(px) else url
    val cached = DesktopArtworkCache.peek(sized)
    val loaded by produceState<ImageBitmap?>(
        initialValue = cached,
        key1 = sized,
    ) {
        value = cached ?: DesktopArtworkCache.load(sized)
    }
    val bitmap = cached ?: loaded
    if (bitmap == null) {
        Box(modifier.background(Color(0xFF2B2B35)))
    } else {
        val painter = remember(bitmap) { BitmapPainter(bitmap) }
        Image(
            painter = painter,
            contentDescription = contentDescription,
            contentScale = contentScale,
            modifier = modifier,
        )
    }
}
