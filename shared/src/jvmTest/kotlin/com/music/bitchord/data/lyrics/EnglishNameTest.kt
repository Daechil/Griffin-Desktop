package com.music.bitchord.data.lyrics

import com.music.bitchord.data.lyrics.OriginalNames.AppleCandidate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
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
    fun `the Apple row nearest in length is taken, within five seconds`() {
        val rows = listOf(
            AppleCandidate("Wild Flower (Remastered)", "Someone Else", 317),
            AppleCandidate("Wild Flower", "Park Hyo Shin", 314),
        )
        assertEquals(OriginalNames.Name("Wild Flower", "Park Hyo Shin"), pick(rows, "야생화", "박효신", 312))
        assertNull(pick(rows, "야생화", "박효신", 306))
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
