package com.music.bitchord.desktop

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DesktopArtworkTest {

    @Test
    fun `peek returns cached value synchronously after load and null before or after clear`() = runBlocking {
        assertNull(DesktopArtworkCache.peek(null))
        assertNull(DesktopArtworkCache.peek("   "))

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val fetches = AtomicInteger(0)
            val store = DesktopArtworkStore<String>(
                budgetBytes = 1024L,
                sizeOf = { it.length.toLong() },
                scope = scope,
                fetch = { url ->
                    fetches.incrementAndGet()
                    "decoded:$url"
                },
            )

            val url = "https://example.invalid/cover.jpg"
            assertNull(store.peek(null))
            assertNull(store.peek(""))
            assertNull(store.peek(url))

            assertEquals("decoded:$url", store.load(url))
            assertEquals(1, fetches.get())
            assertEquals("decoded:$url", store.peek(url))
            // Second load hits the memory cache without calling fetch again.
            assertEquals("decoded:$url", store.load(url))
            assertEquals(1, fetches.get())

            store.clear()
            assertNull(store.peek(url))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `concurrent requests for the same url coalesce into a single fetch`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val fetchCalls = AtomicInteger(0)
            val started = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            val store = DesktopArtworkStore<String>(
                budgetBytes = 4096L,
                sizeOf = { it.length.toLong() },
                scope = scope,
                fetch = { url ->
                    fetchCalls.incrementAndGet()
                    started.complete(Unit)
                    release.await()
                    "art:$url"
                },
            )

            val url = "https://example.invalid/album.jpg"
            val jobs = List(20) {
                async(Dispatchers.Default) { store.load(url) }
            }
            withTimeout(5_000L) { started.await() }
            // Give all sibling coroutines a moment to join the in-flight entry.
            delay(50L)
            assertEquals(1, store.inFlightCount)
            release.complete(Unit)

            val results = withTimeout(5_000L) { jobs.awaitAll() }
            assertTrue(results.all { it == "art:$url" })
            assertEquals(1, fetchCalls.get(), "concurrent callers should share one fetch")
            assertEquals(0, store.inFlightCount)
            assertEquals("art:$url", store.peek(url))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `cancelling one waiter keeps the shared download alive for remaining waiters`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val fetchCalls = AtomicInteger(0)
            val started = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            val store = DesktopArtworkStore<String>(
                budgetBytes = 4096L,
                sizeOf = { it.length.toLong() },
                scope = scope,
                fetch = { url ->
                    fetchCalls.incrementAndGet()
                    started.complete(Unit)
                    release.await()
                    "shared:$url"
                },
            )

            val url = "https://example.invalid/shared.jpg"
            val first = async(Dispatchers.Default) { store.load(url) }
            withTimeout(5_000L) { started.await() }
            val second = async(Dispatchers.Default) { store.load(url) }
            val third = async(Dispatchers.Default) { store.load(url) }
            delay(50L)

            // Cancel the initiator while other waiters are still awaiting the same URL.
            first.cancelAndJoin()
            release.complete(Unit)

            assertEquals("shared:$url", withTimeout(5_000L) { second.await() })
            assertEquals("shared:$url", withTimeout(5_000L) { third.await() })
            assertEquals(1, fetchCalls.get())
            assertEquals(0, store.inFlightCount)
            assertEquals("shared:$url", store.peek(url))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `cancelling all waiters cancels the underlying fetch and allows a fresh retry`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val fetchCalls = AtomicInteger(0)
            val firstStarted = CompletableDeferred<Unit>()
            val firstCancelled = CompletableDeferred<Unit>()
            val store = DesktopArtworkStore<String>(
                budgetBytes = 4096L,
                sizeOf = { it.length.toLong() },
                scope = scope,
                fetch = { url ->
                    val callNumber = fetchCalls.incrementAndGet()
                    if (callNumber == 1) {
                        firstStarted.complete(Unit)
                        try {
                            CompletableDeferred<Unit>().await()
                        } catch (e: CancellationException) {
                            firstCancelled.complete(Unit)
                            throw e
                        }
                    }
                    "retried:$url"
                },
            )

            val url = "https://example.invalid/cancel-all.jpg"
            val waiter1 = launch(Dispatchers.Default) { store.load(url) }
            withTimeout(5_000L) { firstStarted.await() }
            val waiter2 = launch(Dispatchers.Default) { store.load(url) }
            delay(50L)

            waiter1.cancelAndJoin()
            assertTrue(!firstCancelled.isCompleted, "fetch must remain active while waiter2 is waiting")

            waiter2.cancelAndJoin()
            withTimeout(5_000L) { firstCancelled.await() }
            assertEquals(0, store.inFlightCount)
            assertNull(store.peek(url))

            assertEquals("retried:$url", store.load(url))
            assertEquals(2, fetchCalls.get())
            assertEquals("retried:$url", store.peek(url))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a failed fetch clears in-flight state without poisoning the cache`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val attempts = AtomicInteger(0)
            val store = DesktopArtworkStore<String>(
                budgetBytes = 4096L,
                sizeOf = { it.length.toLong() },
                scope = scope,
                fetch = { url ->
                    if (attempts.incrementAndGet() == 1) error("transient failure")
                    "ok:$url"
                },
            )

            val url = "https://example.invalid/flaky.jpg"
            assertNull(store.load(url))
            assertEquals(0, store.inFlightCount)
            assertNull(store.peek(url))

            assertEquals("ok:$url", store.load(url))
            assertEquals(2, attempts.get())
            assertEquals("ok:$url", store.peek(url))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `okhttp fetch coalesces concurrent http downloads into one network request and populates peek`() = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val executor = Executors.newCachedThreadPool()
        server.executor = executor
        val hits = AtomicInteger(0)
        val firstHit = CountDownLatch(1)
        val allowReply = CountDownLatch(1)
        val payload = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3, 4)

        server.createContext("/cover.png") { exchange ->
            hits.incrementAndGet()
            firstHit.countDown()
            allowReply.await(5, TimeUnit.SECONDS)
            exchange.sendResponseHeaders(200, payload.size.toLong())
            exchange.responseBody.use { it.write(payload) }
        }
        server.start()

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val url = "http://127.0.0.1:${server.address.port}/cover.png"
            val store = DesktopArtworkStore<ByteArray>(
                budgetBytes = 64 * 1024L,
                sizeOf = { it.size.toLong() },
                scope = scope,
                fetch = { DesktopArtworkCache.fetchArtworkBytes(it) },
            )
            assertNull(store.peek(url))

            val callers = List(15) {
                async(Dispatchers.Default) { store.load(url) }
            }
            assertTrue(firstHit.await(5, TimeUnit.SECONDS), "expected OkHttp request to reach local server")
            delay(80L)
            allowReply.countDown()

            val results = withTimeout(5_000L) { callers.awaitAll() }
            assertEquals(1, hits.get(), "15 concurrent callers should trigger exactly 1 HTTP request")
            assertEquals(0, store.inFlightCount)
            for (result in results) {
                assertNotNull(result)
                assertContentEquals(payload, result)
            }
            val peeked = store.peek(url)
            assertNotNull(peeked)
            assertContentEquals(payload, peeked)
        } finally {
            allowReply.countDown()
            scope.cancel()
            server.stop(0)
            executor.shutdownNow()
        }
    }

    @Test
    fun `cancelling an okhttp artwork fetch aborts the in-flight call promptly`() = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val executor = Executors.newCachedThreadPool()
        server.executor = executor
        val requestArrived = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        val cancelledOnClient = AtomicBoolean(false)

        server.createContext("/slow.png") { exchange ->
            requestArrived.countDown()
            releaseServer.await(5, TimeUnit.SECONDS)
            runCatching {
                exchange.sendResponseHeaders(200, 4)
                exchange.responseBody.use { it.write(byteArrayOf(1, 2, 3, 4)) }
            }
        }
        server.start()

        try {
            val url = "http://127.0.0.1:${server.address.port}/slow.png"
            val job = launch(Dispatchers.IO) {
                try {
                    DesktopArtworkCache.fetchArtworkBytes(url)
                } catch (e: CancellationException) {
                    cancelledOnClient.set(true)
                    throw e
                }
            }
            assertTrue(requestArrived.await(5, TimeUnit.SECONDS))
            withTimeout(2_000L) { job.cancelAndJoin() }
            assertTrue(cancelledOnClient.get(), "cancelling coroutine must cancel the OkHttp fetch")
        } finally {
            releaseServer.countDown()
            server.stop(0)
            executor.shutdownNow()
        }
    }
}
