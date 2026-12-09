package com.music.bitchord.data.lyrics

import com.music.bitchord.data.lyrics.OriginalNames.AppleCandidate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking

class EnglishNameTest {
    @Test
    fun `a Hangul aside leaves the English title, and the first artist is kept`() {
        assertEquals(
            OriginalNames.Name("Through the Night", "IU"),
            OriginalNames.englishName("Through the Night (밤편지)", "IU", "밤편지", "아이유(IU)"),
        )
        assertEquals(
            OriginalNames.Name("Spring Day", "BTS"),
            OriginalNames.englishName("Spring Day", "BTS", "봄날", "BTS (방탄소년단)"),
        )
    }

    @Test
    fun `a bracket that is not Hangul stays`() {
        assertEquals(
            OriginalNames.Name("Seven (feat. Latto)", "Jung Kook"),
            OriginalNames.englishName("Seven (feat. Latto)", "Jung Kook", "Seven (feat. Latto)", "정국"),
        )
    }

    private fun pick(rows: List<AppleCandidate>, title: String, artist: String, seconds: Int?) =
        OriginalNames.pickAppleMatch(rows, title, artist, seconds, queriedWithArtist = true)

    @Test
    fun `a romanised artist's top row is taken, within two seconds`() {
        val rows = listOf(
            AppleCandidate("Wild Flower", "Park Hyo Shin", 314),
            AppleCandidate("Wild Flower (Remastered)", "Someone Else", 317),
        )
        assertEquals(OriginalNames.Name("Wild Flower", "Park Hyo Shin"), pick(rows, "야생화", "박효신", 312))
        assertNull(pick(rows, "야생화", "박효신", 306))
    }

    @Test
    fun `without a shared artist a lower row or a looser length is another song`() {
        // The romanised original is second: another singer's row is on top.
        val second = listOf(
            AppleCandidate("Wild Flower (Remastered)", "Someone Else", 317),
            AppleCandidate("Wild Flower", "Park Hyo Shin", 314),
        )
        assertNull(pick(second, "야생화", "박효신", 312))
        // On top, but three to five seconds off.
        assertNull(pick(listOf(AppleCandidate("Wild Flower", "Somebody", 316)), "야생화", "박효신", 312))
        // A shared artist keeps the five-second bar, on any row.
        val credited = listOf(
            AppleCandidate("Through the Night", "Somebody", 300),
            AppleCandidate("Through the Night", "IU", 258),
        )
        assertEquals(OriginalNames.Name("Through the Night", "IU"), pick(credited, "밤편지", "아이유(IU)", 253))
    }

    @Test
    fun `FTISLAND and Feather are names, not a feat credit`() {
        assertEquals("FTISLAND", OriginalNames.englishName("Severely", "FTISLAND", "지독하게", "FT아일랜드")?.artist)
        assertEquals("Feather", OriginalNames.englishName("Song", "Feather", "노래", "페더")?.artist)
        assertEquals("IU", OriginalNames.englishName("Song", "IU feat. SUGA", "노래", "아이유")?.artist)
        assertEquals("IU", OriginalNames.englishName("Song", "IU ft. SUGA", "노래", "아이유")?.artist)
    }

    @Test
    fun `a Claude request never sent or failing for now is not held off for a day`() = runBlocking {
        for (failure in listOf(
            ClaudeFailure.COOLDOWN, ClaudeFailure.BUDGET, ClaudeFailure.DAILY_BUDGET, ClaudeFailure.KEY_REJECTED,
            ClaudeFailure.RATE_LIMIT, ClaudeFailure.OVERLOADED, ClaudeFailure.SERVER_ERROR,
            ClaudeFailure.NETWORK, ClaudeFailure.TIMEOUT,
        )) {
            assertTrue(LyricsTranslation.nativeNameRetrySoon(failure), failure.name)
        }
        assertFalse(LyricsTranslation.nativeNameRetrySoon(ClaudeFailure.BAD_ANSWER))
        assertFalse(LyricsTranslation.nativeNameRetrySoon(ClaudeFailure.REFUSAL))
        val enabled = LyricsTranslation.claudeEnabled
        try {
            LyricsTranslation.claudeEnabled = false
            assertEquals(LyricsTranslation.NativeNameResult.Unavailable(retryLater = true), LyricsTranslation.nativeName("밤편지", "아이유"))
        } finally {
            LyricsTranslation.claudeEnabled = enabled
        }
    }

    @Test
    fun `a live lookup leaves Claude out of the stages`() {
        val enabled = LyricsTranslation.claudeEnabled
        val key = LyricsTranslation.claudeApiKey
        try {
            LyricsTranslation.claudeEnabled = true
            LyricsTranslation.claudeApiKey = "test-key"
            assertEquals(2, OriginalNames.crossCatalogueStages(null, "밤편지", "아이유", 253, allowClaude = false).size)
        } finally {
            LyricsTranslation.claudeEnabled = enabled
            LyricsTranslation.claudeApiKey = key
        }
    }

    @Test
    fun `another take is refused for the original`() {
        val rows = listOf(
            AppleCandidate("Every Moment Of You (Piano Version)", "Sung Si Kyung", 240),
            AppleCandidate("Every moment of you", "Sung Si Kyung", 242),
        )
        assertEquals("Every moment of you", pick(rows, "너의 모든 순간", "성시경", 240)?.title)
    }

    @Test
    fun `without a length only the top row of a Hangul title is taken on trust`() {
        val top = AppleCandidate("Through the Night (밤편지)", "IU", null)
        assertEquals(OriginalNames.Name("Through the Night", "IU"), pick(listOf(top), "밤편지", "아이유(IU)", null))
        assertNull(OriginalNames.pickAppleMatch(listOf(top), "밤편지", "아이유", null, queriedWithArtist = false))
        assertNull(pick(listOf(AppleCandidate("Palette (팔레트)", "IU", null)), "밤편지", "아이유(IU)", null))
    }

    @Test
    fun `a title-only search has to name the artist too`() {
        fun titleOnly(row: AppleCandidate) =
            OriginalNames.pickAppleMatch(listOf(row), "밤편지", "아이유(IU)", 253, queriedWithArtist = false)
        assertNull(titleOnly(AppleCandidate("Through the Night", "Somebody", 253)))
        assertEquals("IU", titleOnly(AppleCandidate("Through the Night", "IU", 254))?.artist)
    }

    @Test
    fun `without a length neither search nor Claude is asked for the original`() {
        val enabled = LyricsTranslation.claudeEnabled
        val key = LyricsTranslation.claudeApiKey
        try {
            LyricsTranslation.claudeEnabled = true
            LyricsTranslation.claudeApiKey = "test-key"
            // Only listed, never run: Apple alone without a length, then search and Claude as well.
            assertEquals(1, OriginalNames.crossCatalogueStages(null, "밤편지", "아이유", null).size)
            assertEquals(3, OriginalNames.crossCatalogueStages(null, "밤편지", "아이유", 253).size)
        } finally {
            LyricsTranslation.claudeEnabled = enabled
            LyricsTranslation.claudeApiKey = key
        }
    }

    @Test
    fun `the first accepted name ends the walk, and repeats and other takes are not offered`() = runBlocking {
        val offered = mutableListOf<String>()
        var later = false
        val accepted = OriginalNames.firstAccepted(
            listOf(
                suspend { OriginalNames.Name("A", "IU") },
                suspend { error("a failed stage is passed over") },
                suspend { OriginalNames.Name("a", "iu") },
                suspend { OriginalNames.Name("B (Live)", "IU") },
                suspend { OriginalNames.Name("C", "IU") },
                suspend { later = true; null },
            ),
            emptySet(),
        ) { offered += it.title; it.title == "C" }
        assertEquals("C", accepted?.title)
        assertEquals(listOf("A", "C"), offered)
        assertEquals(false, later)
    }

    @Test
    fun `a Latin name with no video asks nobody`() = runBlocking {
        assertNull(OriginalNames.forCrossCatalogue(null, "Celebrity", "IU", 195) { error("nothing to offer") })
    }

    @Test
    fun `the names already tried are no new answer`() {
        assertNull(OriginalNames.englishName("Celebrity", "IU", "Celebrity", "IU"))
        assertNull(OriginalNames.englishName("Hype Boy", "NewJeans", "Hype Boy", "NewJeans"))
    }
}
