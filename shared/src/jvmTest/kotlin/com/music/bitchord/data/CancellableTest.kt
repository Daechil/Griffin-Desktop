package com.music.bitchord.data

import kotlinx.coroutines.CancellationException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class CancellableTest {

    @Test
    fun `returns success when block succeeds`() {
        val result = runCatchingCancellable { 42 }
        assertTrue(result.isSuccess)
        assertEquals(42, result.getOrNull())
    }

    @Test
    fun `rethrows CancellationException without swallowing it`() {
        val expected = CancellationException("cancelled")
        try {
            runCatchingCancellable { throw expected }
            fail("Expected CancellationException to be rethrown")
        } catch (actual: CancellationException) {
            assertSame(expected, actual)
        }
    }

    @Test
    fun `returns failure for regular exceptions`() {
        val expected = IllegalStateException("boom")
        val result = runCatchingCancellable { throw expected }
        assertTrue(result.isFailure)
        assertSame(expected, result.exceptionOrNull())
    }
}
