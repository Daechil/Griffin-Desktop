package com.music.bitchord.data.sources

import com.music.bitchord.data.model.Song
import kotlin.test.Test
import kotlin.test.assertEquals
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

    @Test
    fun aBackingTrackInAnySpellingIsNotTheVocal() {
        for (title in listOf("밤편지 (Inst.)", "밤편지 (인스트)", "밤편지 (반주)", "밤편지 (어쿠스틱)")) {
            assertFalse(TrackMatcher.matches(song(title, "IU"), "밤편지", "IU"), title)
        }
        assertFalse(TrackMatcher.matches(song("Song Inst", "IU"), "Song", "IU"))
        // One take, two spellings.
        assertTrue(TrackMatcher.matches(song("밤편지 (Instrumental)", "IU"), "밤편지 (Inst.)", "IU"))
        assertTrue(TrackMatcher.matches(song("Song (Live)", "IU"), "Song (라이브)", "IU"))
        assertEquals(setOf("instrumental"), TrackMatcher.parseTitle("밤편지 (Inst.)").versions)
    }

    @Test
    fun aOneLetterArtistIsStillAName() {
        assertTrue(TrackMatcher.sharesArtist("V", "V"))
        assertFalse(TrackMatcher.sharesArtist("V", "Somebody"))
        // Initials next to a full name still go.
        assertTrue(TrackMatcher.sharesArtist("A. R. Rahman", "AR Rahman"))
    }

    @Test
    fun withInATitleIsPartOfIt() {
        assertEquals("staywithme", TrackMatcher.parseTitle("Stay With Me").core)
        assertEquals("withyou", TrackMatcher.parseTitle("With You").core)
        // A bracketed guest is still packaging.
        assertEquals("song", TrackMatcher.parseTitle("Song (with Someone)").core)
    }

    @Test
    fun aTitleThatIsAllBracketIsStillTheTitle() {
        val nice = TrackMatcher.parseTitle("(Nice Dream)")
        assertEquals("nicedream", nice.core)
        assertTrue(nice.context.isEmpty())
        assertEquals("sic", TrackMatcher.parseTitle("(sic)").core)
        assertEquals("꿈", TrackMatcher.parseTitle("(꿈)").core)
        assertEquals("nicedream", TrackMatcher.parseTitle("(Nice Dream) (Remastered 2009)").core)
        val acoustic = TrackMatcher.parseTitle("(Nice Dream) (Acoustic)")
        assertEquals("nicedream", acoustic.core)
        assertEquals(setOf("acoustic"), acoustic.versions)
    }

    @Test
    fun aTitleThatIsAllBracketHasSomethingToAskAndMatches() {
        assertTrue("sic" in TrackMatcher.queries(TrackMatcher.Target("(sic)", "Slipknot")))
        assertTrue(TrackMatcher.queries(TrackMatcher.Target("(Nice Dream)", "Radiohead")).isNotEmpty())
        assertTrue(TrackMatcher.queries(TrackMatcher.Target("(꿈)", "아이유")).isNotEmpty())
        assertTrue(TrackMatcher.matches(song("(Nice Dream)", "Radiohead"), "(Nice Dream)", "Radiohead"))
        assertTrue(TrackMatcher.matches(song("Nice Dream", "Radiohead"), "(Nice Dream)", "Radiohead"))
        assertTrue(TrackMatcher.matches(song("(sic)", "Slipknot"), "(sic)", "Slipknot"))
        assertFalse(TrackMatcher.matches(song("(Nice Dream) (Acoustic)", "Radiohead"), "(Nice Dream)", "Radiohead"))
    }

    @Test
    fun aPackagingOnlyBracketIsNoTitle() {
        assertEquals("", TrackMatcher.parseTitle("(Official Video)").core)
        assertEquals("", TrackMatcher.parseTitle("(feat. IU)").core)
        assertEquals("", TrackMatcher.parseTitle("(Live)").core)
        assertTrue(TrackMatcher.queries(TrackMatcher.Target("(Official Video)", "Radiohead")).isEmpty())
    }

    @Test
    fun spacedAndJoinedRomanisedArtistSpellingsMatch() {
        assertTrue(TrackMatcher.sharesArtist("LEE YOUNGJI", "Lee Young Ji"))
        assertTrue(TrackMatcher.sharesArtist("Park Hyoshin", "Park Hyo Shin"))
        assertTrue(TrackMatcher.sharesArtist("Jung Kook", "Jungkook"))
        assertFalse(TrackMatcher.sharesArtist("LEE YOUNGJI", "Trip Lee"))
        assertFalse(TrackMatcher.sharesArtist("Queen", "Queens of the Stone Age"))
        assertFalse(TrackMatcher.sharesArtist("A B", "AB"))
    }

    @Test
    fun singleWordOrCrossScriptTitlesNeverWaiveArtistCredit() {
        val robotHangul = TrackMatcher.Target("ROBOT", "이영지", durationSec = 210)
        val robotEnglish = TrackMatcher.Target("ROBOT", "Lee Young Ji", durationSec = 210)
        val unrelated = song("Robot", "Space 92").copy(durationText = "3:30", albumName = "ROBOT")
        assertNull(TrackMatcher.best(listOf(unrelated), robotHangul))
        assertNull(TrackMatcher.best(listOf(unrelated), robotEnglish))

        val multiWordCrossScript = TrackMatcher.Target("Stay With Me", "이영지", durationSec = 172)
        val wrongSinger = song("Stay With Me", "Sam Smith").copy(durationText = "2:52")
        assertNull(TrackMatcher.best(listOf(wrongSinger), multiWordCrossScript))

        // Existing multi-word Latin composer-vs-singer tolerance remains intact.
        val pritamTarget = TrackMatcher.Target("Jhak Maar Ke", "Pritam", durationSec = 233)
        val neeraRow = song("Jhak Maar Ke", "Neeraj Shridhar").copy(durationText = "3:53")
        assertEquals(neeraRow, TrackMatcher.best(listOf(neeraRow), pritamTarget))
    }
}
