package com.music.bitchord.data.sources

import com.music.bitchord.data.model.Song
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TrackMatcherAccentsTest {
    private fun song(title: String, artist: String) =
        Song(videoId = "x", title = title, artist = artist, thumbnailUrl = null)

    @Test
    fun aTurkishTitleMatchesItsUnaccentedUpload() {
        assertTrue(TrackMatcher.matches(song("Simarik", "Tarkan"), "Şımarık", "Tarkan"))
        assertTrue(TrackMatcher.matches(song("Şımarık", "Tarkan"), "Simarik", "Tarkan"))
    }

    @Test
    fun anAccentedArtistMatchesItsUnaccentedSpelling() {
        assertTrue(TrackMatcher.matches(song("Nilüfer", "Muslum Gurses"), "Nilüfer", "Müslüm Gürses"))
    }

    @Test
    fun aDifferentTitleStillDoesNotMatch() {
        assertFalse(TrackMatcher.matches(song("Kuzu Kuzu", "Tarkan"), "Şımarık", "Tarkan"))
    }

    @Test
    fun aBracketedAliasIsTheSameArtist() {
        assertTrue(TrackMatcher.sharesArtist("아이유(IU)", "IU"))
        assertTrue(TrackMatcher.sharesArtist("악뮤(AKMU)", "AKMU"))
        assertTrue(TrackMatcher.sharesArtist("BTS (방탄소년단)", "BTS"))
        assertTrue(TrackMatcher.sharesArtist("비(Rain)", "Rain"))
        assertTrue(TrackMatcher.sharesArtist("비", "비"))
    }

    @Test
    fun aBracketedChannelLabelIsNoAlias() {
        assertFalse(TrackMatcher.sharesArtist("Tarkan (Topic)", "Someone (Topic)"))
    }

    @Test
    fun aBracketOpeningANameIsPartOfIt() {
        assertTrue(TrackMatcher.sharesArtist("(G)I-DLE", "GIDLE"))
        assertTrue(TrackMatcher.sharesArtist("G-IDLE", "(G)I-DLE"))
        assertTrue(TrackMatcher.sharesArtist("(여자)아이들((G)I-DLE)", "(G)I-DLE"))
        assertTrue(TrackMatcher.sharesArtist("Someone, (G)I-DLE", "GIDLE"))
        assertFalse(TrackMatcher.sharesArtist("(여자)아이들", "여자"))
    }

    @Test
    fun anAliasIsNotASecondCredit() {
        val target = TrackMatcher.Target("밤편지", "아이유", durationSec = 253)
        val rows = listOf("아이유(IU)", "IU").map { song("밤편지", it).copy(durationText = "4:13") }
        assertNull(TrackMatcher.uniquelyMostCreditedCloseMatch(rows, target))
    }

    @Test
    fun aHangulTitleStillHasSomethingToAsk() {
        val queries = TrackMatcher.queries(TrackMatcher.Target("밤편지", "아이유(IU)"))
        assertTrue("밤편지" in queries)
    }

    @Test
    fun otherScriptsKeepTheirMarks() {
        // Hindi vowel signs are combining marks; they tell these two words apart.
        assertTrue(TrackMatcher.foldLatin("दिल") != TrackMatcher.foldLatin("दल"))
    }

    @Test
    fun aCjkTitlesAccentedRomanizationStillFilesTheUpload() {
        // The bracketed romaji is compared with the other title's (folded) core.
        val cjk = TrackMatcher.parseTitle("東京 (Tōkyō)")
        val latin = TrackMatcher.parseTitle("Tōkyō")
        assertTrue(TrackMatcher.isTranslationMatch(cjk, latin))
        assertTrue(TrackMatcher.isTranslationMatch(latin, cjk))
    }
}
