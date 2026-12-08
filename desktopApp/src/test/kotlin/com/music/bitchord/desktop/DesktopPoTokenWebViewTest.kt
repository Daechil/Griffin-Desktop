package com.music.bitchord.desktop

import com.music.bitchord.data.innertube.potoken.PoTokenException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withTimeout
import java.time.Instant
import kotlin.coroutines.Continuation
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DesktopPoTokenWebViewTest {

    private fun noopContinuation(): Continuation<DesktopPoTokenWebView> =
        Continuation(EmptyCoroutineContext) {}

    @Test
    fun `requestKey uses monotonic counter and never interpolates raw identifier`(): Unit = runBlocking {
        val scripts = mutableListOf<String>()
        val view = DesktopPoTokenWebView.createForTest(
            continuation = noopContinuation(),
            dispatcher = Dispatchers.Unconfined,
            scriptExecutor = { script -> scripts += script },
        )
        view.onMinterCreated()

        val malicious = """abc"; window.pwned = 1; //"""
        val deferred = async(Dispatchers.Unconfined) {
            view.generatePoToken(malicious)
        }

        assertEquals(1, scripts.size)
        val script = scripts.single()
        assertTrue(script.contains("""var requestKey = "#1""""), "expected monotonic key, got:\n$script")
        assertFalse(script.contains("window.pwned"), "identifier must not be interpolated into JS string")

        view.onObtainPoTokenResult("#1", "1,2,3")
        assertTrue(deferred.await().isNotEmpty())
        assertEquals(0, view.pendingContinuationCountForTest())
        view.close()
    }

    @Test
    fun `cancelling generatePoToken removes pending continuation`(): Unit = runBlocking {
        val view = DesktopPoTokenWebView.createForTest(
            continuation = noopContinuation(),
            dispatcher = Dispatchers.Unconfined,
        )
        view.onMinterCreated()

        val job = async(Dispatchers.Unconfined) {
            view.generatePoToken("video-id-123")
        }
        assertEquals(1, view.pendingContinuationCountForTest())

        job.cancel(CancellationException("caller cancelled"))
        assertEquals(0, view.pendingContinuationCountForTest())
        view.close()
    }

    @Test
    fun `close immediately fails all pending poToken requests without waiting for timeout`(): Unit = runBlocking {
        supervisorScope {
            val view = DesktopPoTokenWebView.createForTest(
                continuation = noopContinuation(),
                dispatcher = Dispatchers.Unconfined,
            )
            view.onMinterCreated()

            val first = async(Dispatchers.Unconfined) { view.generatePoToken("id-1") }
            val second = async(Dispatchers.Unconfined) { view.generatePoToken("id-2") }
            assertEquals(2, view.pendingContinuationCountForTest())

            view.close()

            assertEquals(0, view.pendingContinuationCountForTest())
            withTimeout(1_000) {
                assertFailsWith<PoTokenException> { first.await() }
                assertFailsWith<PoTokenException> { second.await() }
            }
        }
    }

    @Test
    fun `isExpired handles uninitialized expirationInstant safely`() {
        val view = DesktopPoTokenWebView.createForTest(
            continuation = noopContinuation(),
            dispatcher = Dispatchers.Unconfined,
        )
        assertTrue(view.isExpired, "uninitialized expirationInstant must report expired without throwing")

        view.setExpirationForTest(Instant.now().plusSeconds(300))
        assertFalse(view.isExpired)

        view.setExpirationForTest(Instant.now().minusSeconds(10))
        assertTrue(view.isExpired)
        view.close()
    }

    @Test
    fun `onUncaught after initialization marks dead and fails pending requests with JS error`(): Unit = runBlocking {
        supervisorScope {
            val view = DesktopPoTokenWebView.createForTest(
                continuation = noopContinuation(),
                dispatcher = Dispatchers.Unconfined,
            )
            view.onMinterCreated()

            val pending = async(Dispatchers.Unconfined) { view.generatePoToken("id-uncaught") }
            assertEquals(1, view.pendingContinuationCountForTest())

            view.onUncaught("Uncaught TypeError: boom (42)")

            assertTrue(view.isDead)
            assertEquals(0, view.pendingContinuationCountForTest())
            val error = assertFailsWith<PoTokenException> { pending.await() }
            assertTrue(error.message?.contains("TypeError: boom") == true, "unexpected message: ${error.message}")
        }
    }
}
