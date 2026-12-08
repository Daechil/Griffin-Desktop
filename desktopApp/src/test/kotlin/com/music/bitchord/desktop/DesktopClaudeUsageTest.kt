package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.LyricsTranslation
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The desktop's Claude tallies: the phone's price table, the monthly limit and the month's rollover. */
class DesktopClaudeUsageTest {

    private var month = "2026-11"

    @BeforeTest
    fun setUp() {
        // No store: nothing reaches the real preferences.
        DesktopClaudeUsage.install(null) { month }
        DesktopClaudeUsage.resetCurrentMonth()
        DesktopClaudeUsage.setMonthlyLimitUsd(DesktopClaudeUsage.DEFAULT_LIMIT_USD)
    }

    private fun near(expected: Double, actual: Double) =
        assertTrue(kotlin.math.abs(expected - actual) < 1e-9, "expected $expected, got $actual")

    private val haiku = LyricsTranslation.CLAUDE_HAIKU
    private val sonnet = LyricsTranslation.CLAUDE_SONNET

    @Test
    fun `haiku and sonnet are priced per million tokens`() {
        assertEquals(0.10 to 0.50, DesktopClaudeUsage.pricePerMillion(haiku))
        assertEquals(2.0 to 10.0, DesktopClaudeUsage.pricePerMillion(sonnet))
        val usage = DesktopClaudeUsage.Usage(month, mapOf(sonnet to 1_000_000L), mapOf(sonnet to 1_000_000L))
        near(12.0, usage.estimatedUsd())
    }

    @Test
    fun `web search is ten dollars a thousand`() {
        DesktopClaudeUsage.recordSearch(1_000)
        near(10.0, DesktopClaudeUsage.usage.value.estimatedUsd())
        assertEquals(0L, DesktopClaudeUsage.usage.value.inputTokens)
    }

    @Test
    fun `batch is half price`() {
        assertEquals(1.0 to 5.0, DesktopClaudeUsage.pricePerMillion(sonnet + LyricsTranslation.BATCH_MODEL_SUFFIX))
        assertEquals(0.05 to 0.25, DesktopClaudeUsage.pricePerMillion(haiku + LyricsTranslation.BATCH_MODEL_SUFFIX))
    }

    @Test
    fun `cache reads and writes follow the input price`() {
        near(0.01, DesktopClaudeUsage.pricePerMillion(haiku + LyricsTranslation.CACHE_READ_SUFFIX).first)
        near(0.1, DesktopClaudeUsage.pricePerMillion(sonnet + LyricsTranslation.CACHE_READ_SUFFIX).first)
        near(2.5, DesktopClaudeUsage.pricePerMillion(sonnet + LyricsTranslation.CACHE_WRITE_SUFFIX).first)
        near(0.125, DesktopClaudeUsage.pricePerMillion(haiku + LyricsTranslation.CACHE_WRITE_SUFFIX).first)
        // Cached input is not counted as full-price input.
        DesktopClaudeUsage.record(haiku + LyricsTranslation.CACHE_READ_SUFFIX, 500L, 0L)
        DesktopClaudeUsage.record(haiku, 100L, 20L)
        assertEquals(100L, DesktopClaudeUsage.usage.value.inputTokens)
        assertEquals(20L, DesktopClaudeUsage.usage.value.outputTokens)
    }

    @Test
    fun `over budget only at or above the cap`() {
        DesktopClaudeUsage.setMonthlyLimitUsd(1.0)
        DesktopClaudeUsage.record(sonnet, 0L, 50_000L) // $0.50
        assertFalse(DesktopClaudeUsage.isOverBudget())
        DesktopClaudeUsage.record(sonnet, 0L, 50_000L) // $1.00
        assertTrue(DesktopClaudeUsage.isOverBudget())
        DesktopClaudeUsage.record(sonnet, 0L, 50_000L) // $1.50
        assertTrue(DesktopClaudeUsage.isOverBudget())
    }

    @Test
    fun `no limit is never over budget`() {
        DesktopClaudeUsage.setMonthlyLimitUsd(0.0)
        DesktopClaudeUsage.record(sonnet, 0L, 100_000_000L)
        assertFalse(DesktopClaudeUsage.isOverBudget())
    }

    @Test
    fun `a new month keeps last month's cost and clears the tallies`() {
        DesktopClaudeUsage.setMonthlyLimitUsd(1.0)
        DesktopClaudeUsage.record(sonnet, 0L, 200_000L) // $2.00
        assertTrue(DesktopClaudeUsage.isOverBudget())
        month = "2026-12"
        assertFalse(DesktopClaudeUsage.isOverBudget())
        val now = DesktopClaudeUsage.usage.value
        assertEquals("2026-12", now.month)
        assertTrue(now.isEmpty)
        assertTrue(now.inputByModel.isEmpty() && now.outputByModel.isEmpty())
        near(2.0, now.previousMonthUsd!!)
    }

    @Test
    fun `a gap of months carries nothing over`() {
        DesktopClaudeUsage.record(sonnet, 0L, 200_000L)
        month = "2027-02"
        DesktopClaudeUsage.record(haiku, 10L, 0L)
        assertNull(DesktopClaudeUsage.usage.value.previousMonthUsd)
    }

    @Test
    fun `reset clears this month but keeps last month`() {
        DesktopClaudeUsage.record(sonnet, 0L, 100_000L)
        month = "2026-12"
        DesktopClaudeUsage.record(haiku, 1_000L, 1_000L)
        DesktopClaudeUsage.resetCurrentMonth()
        val now = DesktopClaudeUsage.usage.value
        assertTrue(now.isEmpty)
        near(0.0, now.estimatedUsd())
        near(1.0, now.previousMonthUsd!!)
    }

    @Test
    fun `the usage survives a round trip through JSON`() {
        val usage = DesktopClaudeUsage.Usage(month, mapOf(haiku to 3L), mapOf(haiku to 4L), 1.5)
        val json = kotlinx.serialization.json.Json
        assertEquals(usage, json.decodeFromString<DesktopClaudeUsage.Usage>(json.encodeToString(DesktopClaudeUsage.Usage.serializer(), usage)))
    }
}
