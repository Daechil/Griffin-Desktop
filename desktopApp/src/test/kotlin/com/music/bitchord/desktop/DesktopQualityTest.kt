package com.music.bitchord.desktop

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DesktopQualityTest {

    @Test
    fun aRungDecidesWhichKindsOfSourceMayAnswer() {
        // Everything, including the sources that can serve bit-exact audio.
        DesktopSourceKind.entries.forEach {
            assertTrue(DesktopAudioQuality.LOSSLESS.permits(it), it.name)
        }
        // No lossless answer is wanted, and a source that can serve one is the slow half of the
        // list.
        assertFalse(DesktopAudioQuality.HIGH.permits(DesktopSourceKind.ADDON))
        assertFalse(DesktopAudioQuality.HIGH.permits(DesktopSourceKind.CUSTOM_MODULE))
        assertTrue(DesktopAudioQuality.HIGH.permits(DesktopSourceKind.YOUTUBE))
        // The lower rungs are YouTube's own ladder and nothing else.
        listOf(DesktopAudioQuality.MEDIUM, DesktopAudioQuality.LOW).forEach { rung ->
            assertFalse(rung.permits(DesktopSourceKind.ADDON), rung.name)
            assertFalse(rung.permits(DesktopSourceKind.TIDAL), rung.name)
        }
    }

    @Test
    fun youtubeAnswersOnEveryRung() {
        // It is what the cap applies to, and the only source that can answer at all when the ones
        // above it are skipped.
        DesktopAudioQuality.entries.forEach {
            assertTrue(it.permits(DesktopSourceKind.YOUTUBE), it.name)
        }
    }

    @Test
    fun onlyTheLowestRungIsActuallyABitrateCap() {
        assertEquals(64, DesktopAudioQuality.LOW.maxKbps)
        listOf(DesktopAudioQuality.MEDIUM, DesktopAudioQuality.HIGH, DesktopAudioQuality.LOSSLESS)
            .forEach { assertEquals(Int.MAX_VALUE, it.maxKbps, it.name) }
    }

    @Test
    fun anOlderBuildsCeilingIsMigratedRatherThanReinterpreted() {
        // Three-rung builds had no source gating, so their "HIGH" meant "best available from
        // anything" — this model's LOSSLESS.
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored("HIGH", hasFourRungs = false))
        assertEquals(DesktopAudioQuality.MEDIUM, DesktopAudioQuality.stored("MEDIUM", hasFourRungs = false))
        assertEquals(DesktopAudioQuality.LOW, DesktopAudioQuality.stored("LOW", hasFourRungs = false))
        // Once the four rungs have been seen, a stored HIGH is a real choice.
        assertEquals(DesktopAudioQuality.HIGH, DesktopAudioQuality.stored("HIGH", hasFourRungs = true))
    }

    @Test
    fun anUnsetOrUnreadableCeilingDefaultsToLossless() {
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored(null, hasFourRungs = true))
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored("", hasFourRungs = true))
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored("nonsense", hasFourRungs = true))
        // The download rungs' spelling, in case one was ever written here.
        assertEquals(DesktopAudioQuality.MEDIUM, DesktopAudioQuality.stored("STANDARD", hasFourRungs = true))
    }

    @Test
    fun legacyStoredSourcesDropRemovedKindsWithoutDiscardingOtherEntries() {
        val raw = """
            [
              {"id":"tidal","kind":"TIDAL","enabled":true},
              {"id":"removed-source","kind":"REMOVED_SOURCE","enabled":true},
              {"id":"youtube","kind":"YOUTUBE","enabled":true}
            ]
        """.trimIndent()
        val decoded = DesktopPersistence().decodeStoredSources(raw)
        assertNotNull(decoded)
        assertEquals(
            listOf(DesktopSourceKind.TIDAL, DesktopSourceKind.YOUTUBE),
            decoded.map { it.kind },
        )
        assertNull(DesktopPersistence().decodeStoredSources("not-json"))
    }

    @Test
    fun sourceKindAndAudioQualityLabelsUpdateDynamicallyWithLanguage() {
        val beforeLanguage = DesktopStrings.language.value
        val beforeLocale = java.util.Locale.getDefault()
        try {
            DesktopStrings.setLanguage("en")
            val addonLabelEn = DesktopSourceKind.ADDON.label
            val tidalDetailEn = DesktopSourceKind.TIDAL.detail
            val losslessLabelEn = DesktopAudioQuality.LOSSLESS.label
            val highDetailEn = DesktopAudioQuality.HIGH.detail

            DesktopStrings.setLanguage("ko")
            assertNotEquals(addonLabelEn, DesktopSourceKind.ADDON.label)
            assertNotEquals(tidalDetailEn, DesktopSourceKind.TIDAL.detail)
            assertNotEquals(losslessLabelEn, DesktopAudioQuality.LOSSLESS.label)
            assertNotEquals(highDetailEn, DesktopAudioQuality.HIGH.detail)

            DesktopStrings.setLanguage("en")
            assertEquals(addonLabelEn, DesktopSourceKind.ADDON.label)
            assertEquals(losslessLabelEn, DesktopAudioQuality.LOSSLESS.label)
        } finally {
            DesktopStrings.setLanguage(beforeLanguage)
            java.util.Locale.setDefault(beforeLocale)
        }
    }

    @Test
    fun storedQualityHandlesStandardWhitespaceCaseAndMigrationClearly() {
        assertEquals(DesktopAudioQuality.MEDIUM, DesktopAudioQuality.stored(" standard ", hasFourRungs = true))
        assertEquals(DesktopAudioQuality.MEDIUM, DesktopAudioQuality.stored("STANDARD", hasFourRungs = false))
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored("  ", hasFourRungs = true))
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored("unknown", hasFourRungs = false))
        assertEquals(DesktopAudioQuality.HIGH, DesktopAudioQuality.stored(" high ", hasFourRungs = true))
        assertEquals(DesktopAudioQuality.LOSSLESS, DesktopAudioQuality.stored(" high ", hasFourRungs = false))
    }
}
