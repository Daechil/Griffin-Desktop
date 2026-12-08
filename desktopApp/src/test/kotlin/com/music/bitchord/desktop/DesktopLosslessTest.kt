package com.music.bitchord.desktop

import com.music.bitchord.data.model.Song
import com.music.bitchord.data.sources.lossless.LosslessProvider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.net.ServerSocket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.util.Collections
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** KO: Tidal and Qobuz on the desktop, on the phone's own broker and catalogue code. */
class DesktopLosslessTest {

    private val http: HttpClient = HttpClient.newHttpClient()

    private suspend fun getStatus(url: String): Int = withContext(Dispatchers.IO) {
        http.send(HttpRequest.newBuilder(URI(url)).GET().build(), HttpResponse.BodyHandlers.discarding()).statusCode()
    }

    @Test
    fun `each kind is its own provider and back`() {
        assertEquals(LosslessProvider.Tidal, DesktopLossless.provider(DesktopSourceKind.TIDAL))
        assertEquals(LosslessProvider.Qobuz, DesktopLossless.provider(DesktopSourceKind.QOBUZ))
        assertEquals(DesktopSourceKind.QOBUZ, DesktopLossless.kindOf(LosslessProvider.Qobuz))
        assertEquals(DesktopSourceKind.TIDAL, DesktopLossless.kindOf(LosslessProvider.Tidal))
        assertTrue(DesktopLossless.isLossless(DesktopSourceKind.TIDAL))
        assertFalse(DesktopLossless.isLossless(DesktopSourceKind.YOUTUBE))
    }

    @Test
    fun `a catalogue row belongs to the provider it came from only`() {
        val tidalRow = Song(videoId = "lossless:${LosslessProvider.Tidal.id}:123", title = "t", artist = "a", thumbnailUrl = null)
        assertTrue(DesktopLossless.owns(DesktopSourceKind.TIDAL, tidalRow))
        assertFalse(DesktopLossless.owns(DesktopSourceKind.QOBUZ, tidalRow))
        assertFalse(DesktopLossless.owns(DesktopSourceKind.TIDAL, Song(videoId = "dQw4w9WgXcQ", title = "t", artist = "a", thumbnailUrl = null)))
    }

    @Test
    fun `the packaged runtime carries the module the check's page is served from`() {
        val script = java.io.File("build.gradle.kts").readText()
        assertTrue("\"jdk.httpserver\"" in script, "jdk.httpserver missing: verification would fail in the installed app")
    }

    @Test
    fun `the packaged runtime carries what JavaFX web needs`() {
        val script = java.io.File("build.gradle.kts").readText()
        // javafx.web requires both: scripts return JSObjects, and every loaded page is an HTMLDocument.
        for (module in listOf("jdk.jsobject", "jdk.xml.dom")) {
            assertTrue("\"$module\"" in script, "$module missing: the installed app's web views would fail")
        }
    }

    @Test
    fun `loopback verification skips browser when broker grants session outright`() = runBlocking {
        withTimeout(10_000L) {
            var browserOpened = false
            val stages = mutableListOf<DesktopLosslessStage>()
            var granted: String? = null

            DesktopLossless.runLoopbackVerification(
                label = "Tidal",
                fetchChallenge = { "" },
                completeGrant = { granted = it },
                openBrowser = {
                    browserOpened = true
                    Result.success(Unit)
                },
                onStage = { stages.add(it) },
            )

            assertFalse(browserOpened)
            assertEquals(null, granted)
            assertEquals(listOf(DesktopLosslessStage.PREPARING), stages)
        }
    }

    @Test
    fun `loopback verification completes on direct session-grant callback`() = runBlocking {
        withTimeout(10_000L) {
            val callbackReady = CompletableDeferred<String>()
            var completedGrant: String? = null
            val stages = Collections.synchronizedList(mutableListOf<DesktopLosslessStage>())

            val job = async(Dispatchers.Default) {
                DesktopLossless.runLoopbackVerification(
                    label = "Tidal",
                    fetchChallenge = { callbackUrl ->
                        callbackReady.complete(callbackUrl)
                        "https://api.zarz.moe/v2/challenge?id=demo"
                    },
                    completeGrant = { completedGrant = it },
                    openBrowser = { Result.success(Unit) },
                    onStage = { stages.add(it) },
                )
            }

            val callbackUrl = callbackReady.await()
            assertEquals(200, getStatus("$callbackUrl?grant=gr_direct_123"))
            job.await()

            assertEquals("gr_direct_123", completedGrant)
            assertTrue(DesktopLosslessStage.WAITING_BROWSER in stages)
            assertTrue(DesktopLosslessStage.EXCHANGING in stages)
        }
    }

    @Test
    fun `loopback verification completes on postMessage grant endpoint and rejects wrong token`() = runBlocking {
        withTimeout(10_000L) {
            val relayReady = CompletableDeferred<String>()
            var completedGrant: String? = null

            val job = async(Dispatchers.Default) {
                DesktopLossless.runLoopbackVerification(
                    label = "Qobuz",
                    fetchChallenge = { "https://api.zarz.moe/v2/challenge?id=qobuz" },
                    completeGrant = { completedGrant = it },
                    openBrowser = { Result.success(Unit) },
                    onRelayReady = { relayReady.complete(it) },
                )
            }

            val relayUrl = relayReady.await()
            val origin = relayUrl.substringBefore("/?")
            val token = relayUrl.substringAfter("t=")

            assertEquals(404, getStatus("$origin/grant?t=wrongtoken&grant=gr_bad"))
            assertEquals(200, getStatus("$origin/?t=$token"))
            assertEquals(200, getStatus("$origin/grant?t=$token&grant=gr_relay_456"))
            job.await()

            assertEquals("gr_relay_456", completedGrant)
        }
    }

    @Test
    fun `loopback verification reports popup blocked, popup closed, and tab closed events`() = runBlocking {
        withTimeout(10_000L) {
            val relayReady = CompletableDeferred<String>()
            val stages = Collections.synchronizedList(mutableListOf<DesktopLosslessStage>())

            val job = async(Dispatchers.Default) {
                DesktopLossless.runLoopbackVerification(
                    label = "Tidal",
                    fetchChallenge = { "https://api.zarz.moe/v2/challenge?id=events" },
                    completeGrant = {},
                    openBrowser = { Result.success(Unit) },
                    onRelayReady = { relayReady.complete(it) },
                    onStage = { stages.add(it) },
                    tabCloseGraceMs = 100L,
                    heartbeatTimeoutMs = 5_000L,
                )
            }

            val relayUrl = relayReady.await()
            val origin = relayUrl.substringBefore("/?")
            val token = relayUrl.substringAfter("t=")

            assertEquals(200, getStatus("$origin/?t=$token"))
            assertEquals(200, getStatus("$origin/status?t=$token&event=popup_blocked"))
            assertEquals(200, getStatus("$origin/status?t=$token&event=popup_closed"))
            assertEquals(200, getStatus("$origin/status?t=$token&event=tab_closed"))

            val deadline = System.currentTimeMillis() + 3_000L
            while (DesktopLosslessStage.TAB_CLOSED !in stages && System.currentTimeMillis() < deadline) {
                delay(50L)
            }
            assertEquals(200, getStatus("$origin/grant?t=$token&grant=gr_done"))
            job.await()

            assertTrue(DesktopLosslessStage.POPUP_BLOCKED in stages, "stages=$stages")
            assertTrue(DesktopLosslessStage.POPUP_CLOSED in stages, "stages=$stages")
            assertTrue(DesktopLosslessStage.TAB_CLOSED in stages, "stages=$stages")
        }
    }

    @Test
    fun `loopback verification reports browser disconnected when heartbeat stops`() = runBlocking {
        withTimeout(10_000L) {
            val relayReady = CompletableDeferred<String>()
            val stages = Collections.synchronizedList(mutableListOf<DesktopLosslessStage>())

            val job = async(Dispatchers.Default) {
                DesktopLossless.runLoopbackVerification(
                    label = "Tidal",
                    fetchChallenge = { "https://api.zarz.moe/v2/challenge?id=hb" },
                    completeGrant = {},
                    openBrowser = { Result.success(Unit) },
                    onRelayReady = { relayReady.complete(it) },
                    onStage = { stages.add(it) },
                    tabCloseGraceMs = 5_000L,
                    heartbeatTimeoutMs = 200L,
                )
            }

            val relayUrl = relayReady.await()
            val origin = relayUrl.substringBefore("/?")
            val token = relayUrl.substringAfter("t=")
            assertEquals(200, getStatus("$origin/?t=$token"))

            val deadline = System.currentTimeMillis() + 3_000L
            while (DesktopLosslessStage.BROWSER_DISCONNECTED !in stages && System.currentTimeMillis() < deadline) {
                delay(50L)
            }
            assertEquals(200, getStatus("$origin/grant?t=$token&grant=gr_recovered"))
            job.await()

            assertTrue(DesktopLosslessStage.BROWSER_DISCONNECTED in stages, "stages=$stages")
        }
    }

    @Test
    fun `verifier suppresses cancelled source for auto-verify until user requests again`() {
        DesktopLosslessVerifier.resetForTest()
        try {
            DesktopLosslessVerifier.request(DesktopSourceKind.TIDAL, userInitiated = true)
            val cancelled = DesktopLosslessVerifier.dismiss(suppressAutoVerify = true)
            assertTrue(DesktopSourceKind.TIDAL in cancelled)
            assertTrue(DesktopLosslessVerifier.isSuppressed(DesktopSourceKind.TIDAL))

            // Auto-verify request while suppressed is ignored.
            DesktopLosslessVerifier.request(DesktopSourceKind.TIDAL, userInitiated = false)
            assertEquals(null, DesktopLosslessVerifier.pending.value)

            // Clearing suppression allows auto-verify again.
            DesktopLosslessVerifier.clearSuppression(DesktopSourceKind.TIDAL)
            assertFalse(DesktopLosslessVerifier.isSuppressed(DesktopSourceKind.TIDAL))
        } finally {
            DesktopLosslessVerifier.resetForTest()
        }
    }

    @Test
    fun `createLoopbackServer uses preferred port when free and falls back when busy`() = runBlocking {
        val freePort = ServerSocket(0).use { it.localPort }
        val first = DesktopLossless.createLoopbackServer(freePort)
        var second: com.sun.net.httpserver.HttpServer? = null
        try {
            assertEquals(freePort, first.address.port)
            second = DesktopLossless.createLoopbackServer(freePort)
            assertTrue(second.address.port > 0)
            assertTrue(second.address.port != freePort, "busy preferred port must fall back to another port")
        } finally {
            second?.stop(0)
            first.stop(0)
        }
    }

    @Test
    fun `manifestFile maintains bounded LRU cache and cleanupStaleManifests drops aged files`() {
        val dir = java.nio.file.Files.createTempDirectory("griffin-manifest-lru").toFile()
        try {
            // Write 25 manifests with limit 20 -> only 20 most recent should remain.
            repeat(25) { index ->
                val path = DesktopLossless.manifestFile("tidal-$index.mpd", "<MPD>$index</MPD>", dir = dir, maxEntries = 20)
                assertNotNull(path)
            }
            val remaining = dir.listFiles()?.filter { it.name.endsWith(".mpd") }.orEmpty().map { it.name }.toSet()
            assertEquals(20, remaining.size)
            assertFalse("tidal-0.mpd" in remaining)
            assertFalse("tidal-4.mpd" in remaining)
            assertTrue("tidal-5.mpd" in remaining)
            assertTrue("tidal-24.mpd" in remaining)

            // Re-writing tidal-5 bumps it to most recent, so adding tidal-25 evicts tidal-6 instead.
            assertNotNull(DesktopLossless.manifestFile("tidal-5.mpd", "<MPD>5-refreshed</MPD>", dir = dir, maxEntries = 20))
            assertNotNull(DesktopLossless.manifestFile("tidal-25.mpd", "<MPD>25</MPD>", dir = dir, maxEntries = 20))
            val afterTouch = dir.listFiles()?.filter { it.name.endsWith(".mpd") }.orEmpty().map { it.name }.toSet()
            assertEquals(20, afterTouch.size)
            assertTrue("tidal-5.mpd" in afterTouch)
            assertFalse("tidal-6.mpd" in afterTouch)
            assertTrue("tidal-25.mpd" in afterTouch)

            // Startup stale cleanup removes manifests older than maxAgeMs while keeping fresh ones.
            val staleFile = java.io.File(dir, "tidal-stale.mpd").apply {
                writeText("<MPD>old</MPD>")
                setLastModified(1_000L)
            }
            val nowMs = 1_000L + DesktopLossless.MANIFEST_MAX_AGE_MS + 60_000L
            DesktopLossless.cleanupStaleManifests(dir = dir, maxAgeMs = DesktopLossless.MANIFEST_MAX_AGE_MS, maxEntries = 20, nowMs = nowMs)
            assertFalse(staleFile.exists(), "aged manifest should be deleted on startup cleanup")
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `runLoopbackVerification binds preferred loopback port consistently`() = runBlocking {
        val chosenPort = ServerSocket(0).use { it.localPort }
        val origins = mutableListOf<String>()
        repeat(2) {
            withTimeout(10_000L) {
                val relayReady = CompletableDeferred<String>()
                val job = async(Dispatchers.Default) {
                    DesktopLossless.runLoopbackVerification(
                        label = "Tidal",
                        fetchChallenge = { "https://api.zarz.moe/v2/challenge?id=port" },
                        completeGrant = {},
                        openBrowser = { Result.success(Unit) },
                        onRelayReady = { relayReady.complete(it) },
                        preferredPort = chosenPort,
                    )
                }
                val relayUrl = relayReady.await()
                val origin = relayUrl.substringBefore("/?")
                val token = relayUrl.substringAfter("t=")
                origins.add(origin)
                assertEquals(200, getStatus("$origin/grant?t=$token&grant=gr_port"))
                job.await()
            }
        }
        assertEquals(listOf("http://127.0.0.1:$chosenPort", "http://127.0.0.1:$chosenPort"), origins)
    }

    @Test
    fun `showMessage assigns unique ids and clearNotice only drops matching notice`() {
        DesktopPlayerHost.notices.value = null
        try {
            DesktopPlayerHost.showMessage("Tidal 세션을 연장했어요")
            val first = assertNotNull(DesktopPlayerHost.notices.value)
            assertEquals("Tidal 세션을 연장했어요", first.text)

            DesktopPlayerHost.showMessage("Tidal 세션을 연장했어요")
            val second = assertNotNull(DesktopPlayerHost.notices.value)
            assertTrue(second.id > first.id, "repeat identical message must bump Notice.id")

            DesktopPlayerHost.clearNotice(first.id)
            assertEquals(second, DesktopPlayerHost.notices.value)

            DesktopPlayerHost.clearNotice(second.id)
            assertNull(DesktopPlayerHost.notices.value)
        } finally {
            DesktopPlayerHost.notices.value = null
        }
    }
}
