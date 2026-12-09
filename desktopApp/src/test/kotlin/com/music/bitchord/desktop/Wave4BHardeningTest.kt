package com.music.bitchord.desktop

import com.music.bitchord.data.runCatchingCancellable
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.serialization.kotlinx.json.json
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import java.io.File
import java.nio.file.Files
import java.nio.file.Paths
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class Wave4BHardeningTest {

    @Test
    fun `raceLive cancels both lookup and fallback when caller is cancelled`() = runBlocking {
        val externalScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val lookupStarted = CompletableDeferred<Unit>()
            val fallbackStarted = CompletableDeferred<Unit>()
            val lookupCancelled = CompletableDeferred<Unit>()
            val fallbackCancelled = CompletableDeferred<Unit>()
            var caughtCancellation = false

            val caller = launch {
                try {
                    runCatchingCancellable {
                        DesktopSourceRegistry.raceLive(
                            raceScope = externalScope,
                            lookupBlock = {
                                lookupStarted.complete(Unit)
                                try {
                                    awaitCancellation()
                                } finally {
                                    lookupCancelled.complete(Unit)
                                }
                            },
                            fallbackBlock = {
                                fallbackStarted.complete(Unit)
                                try {
                                    awaitCancellation()
                                } finally {
                                    fallbackCancelled.complete(Unit)
                                }
                            },
                        )
                    }
                } catch (e: CancellationException) {
                    caughtCancellation = true
                    throw e
                }
            }

            withTimeout(5_000) {
                lookupStarted.await()
                fallbackStarted.await()
            }
            caller.cancelAndJoin()

            withTimeout(5_000) {
                lookupCancelled.await()
                fallbackCancelled.await()
            }
            assertTrue(caughtCancellation, "runCatchingCancellable must propagate CancellationException")
        } finally {
            externalScope.cancel()
        }
    }

    @Test
    fun `raceLive cancels fallback when substitute lookup wins early`() = runBlocking {
        val externalScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val fallbackStarted = CompletableDeferred<Unit>()
            val fallbackCancelled = CompletableDeferred<Unit>()
            val substitute = DesktopStream(url = "https://example.invalid/lossless.flac", sourceId = "addon-1")

            val resolution = DesktopSourceRegistry.raceLive(
                raceScope = externalScope,
                lookupBlock = {
                    fallbackStarted.await()
                    substitute
                },
                fallbackBlock = {
                    fallbackStarted.complete(Unit)
                    try {
                        awaitCancellation()
                    } finally {
                        fallbackCancelled.complete(Unit)
                    }
                },
            )

            assertEquals(substitute, resolution.stream)
            withTimeout(5_000) { fallbackCancelled.await() }
        } finally {
            externalScope.cancel()
        }
    }

    @Test
    fun `raceLive hands off still-active lookup when fallback wins`() = runBlocking {
        val externalScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val lookupStarted = CompletableDeferred<Unit>()
            val releaseLookup = CompletableDeferred<DesktopStream?>()
            val youtube = DesktopStream(url = "https://example.invalid/youtube.webm", sourceId = "youtube")
            val better = DesktopStream(url = "https://example.invalid/better.flac", sourceId = "addon-1")

            val resolution = DesktopSourceRegistry.raceLive(
                raceScope = externalScope,
                lookupBlock = {
                    lookupStarted.complete(Unit)
                    releaseLookup.await()
                },
                fallbackBlock = {
                    lookupStarted.await()
                    youtube
                },
            )

            assertEquals(youtube, resolution.stream)
            val pending = assertNotNull(resolution.pendingSubstitute)
            assertTrue(pending.isActive)
            releaseLookup.complete(better)
            assertEquals(better, withTimeout(5_000) { pending.await() })
        } finally {
            externalScope.cancel()
        }
    }

    @Test
    fun `DesktopWebSignIn drains queued temp directories via single shared queue`() {
        DesktopWebSignIn.drainPendingTempDirs()
        val dir1 = Files.createTempDirectory("wave4b-signin-1-").toFile()
        val dir2 = Files.createTempDirectory("wave4b-signin-2-").toFile()
        File(dir1, "nested.txt").writeText("a")
        File(dir2, "nested.txt").writeText("b")

        try {
            DesktopWebSignIn.enqueuePendingTempDir(dir1)
            DesktopWebSignIn.enqueuePendingTempDir(dir2)
            assertEquals(2, DesktopWebSignIn.pendingTempDirCount())

            DesktopWebSignIn.drainPendingTempDirs()

            assertEquals(0, DesktopWebSignIn.pendingTempDirCount())
            assertFalse(dir1.exists(), "dir1 should be removed by shared queue drain")
            assertFalse(dir2.exists(), "dir2 should be removed by shared queue drain")
        } finally {
            dir1.deleteRecursively()
            dir2.deleteRecursively()
            DesktopWebSignIn.drainPendingTempDirs()
        }
    }

    @Test
    fun `DesktopSystemBrowserSignIn caches browser detection result`() {
        val originalDetector = DesktopSystemBrowserSignIn.browserDetector
        val calls = AtomicInteger(0)
        val fakeBrowser = DesktopSystemBrowserSignIn.SystemBrowser(
            id = "chrome",
            name = "Chrome",
            executable = Paths.get("chrome-fake"),
        )
        try {
            DesktopSystemBrowserSignIn.resetDetectionCache()
            DesktopSystemBrowserSignIn.browserDetector = {
                calls.incrementAndGet()
                fakeBrowser
            }

            assertEquals(fakeBrowser, DesktopSystemBrowserSignIn.detected)
            assertTrue(DesktopSystemBrowserSignIn.available)
            assertEquals(fakeBrowser, DesktopSystemBrowserSignIn.detected)
            assertEquals(1, calls.get(), "detectBrowser should be cached across repeated UI reads")
        } finally {
            DesktopSystemBrowserSignIn.browserDetector = originalDetector
            DesktopSystemBrowserSignIn.resetDetectionCache()
        }
    }

    @Test
    fun `DesktopModuleManager concurrent loads create only a single engine and close cleanly`() = runBlocking {
        val fetchCount = AtomicInteger(0)
        val engineCount = AtomicInteger(0)
        val closeCount = AtomicInteger(0)
        val enteredFetch = CountDownLatch(1)
        val allowFetchFinish = CountDownLatch(1)

        val manager = DesktopModuleManager(
            fetchText = {
                fetchCount.incrementAndGet()
                enteredFetch.countDown()
                allowFetchFinish.await(5, TimeUnit.SECONDS)
                DesktopHttpResponse(200, "module.exports = { searchTracks: function() { return []; } };", emptyMap())
            },
            engineFactory = { _, _ ->
                val id = engineCount.incrementAndGet()
                object : DesktopModuleRuntime {
                    override fun call(functionName: String, args: List<Any?>): String = """{"id":$id}"""
                    override fun close() {
                        closeCount.incrementAndGet()
                    }
                }
            },
            registerShutdownHook = false,
        )

        val module = DesktopSpineModule(id = "demo", name = "Demo", download = "demo.js")
        val indexUrl = "https://example.invalid/index.json"

        try {
            val jobs = List(8) {
                async(Dispatchers.IO) {
                    manager.load(module, indexUrl).getOrThrow()
                }
            }
            assertTrue(enteredFetch.await(5, TimeUnit.SECONDS))
            allowFetchFinish.countDown()

            val loaded = withTimeout(10_000) { jobs.awaitAll() }
            assertEquals(1, fetchCount.get(), "module script should be fetched once under contention")
            assertEquals(1, engineCount.get(), "concurrent load must construct only one engine")
            loaded.forEach { runtime -> assertSame(loaded.first(), runtime) }
        } finally {
            manager.close()
        }
        assertEquals(1, closeCount.get(), "close must dispose the single loaded engine")
    }

    @Test
    fun `DesktopModuleManager runs real GraalJS context with IOAccess NONE`() = runBlocking {
        val manager = DesktopModuleManager(
            fetchText = {
                DesktopHttpResponse(
                    status = 200,
                    body = """
                        export function searchTracks(query) {
                            return { tracks: [{ id: "t1", title: String(query) }], total: 1 };
                        }
                    """.trimIndent(),
                    headers = emptyMap(),
                )
            },
            registerShutdownHook = false,
        )
        val module = DesktopSpineModule(id = "graal-demo", name = "GraalDemo", download = "graal.js")
        val indexUrl = "https://example.invalid/index.json"
        try {
            val results = List(4) { i ->
                async(Dispatchers.IO) {
                    manager.call(module, indexUrl, "searchTracks", listOf("song-$i")).getOrThrow()
                }
            }.awaitAll()

            results.forEachIndexed { i, output ->
                assertTrue(output.contains("song-$i"), "unexpected output: $output")
            }
        } finally {
            manager.close()
        }
    }

    @Test
    fun `DesktopHttp derived clients share the single HTTP engine`() {
        val derived = DesktopHttp.derived {
            install(ContentNegotiation) { json(Json { ignoreUnknownKeys = true }) }
        }
        assertSame(DesktopHttp.client.engine, derived.engine)
    }
}
