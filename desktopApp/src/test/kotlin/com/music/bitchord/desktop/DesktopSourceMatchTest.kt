package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.OriginalNames
import com.music.bitchord.data.model.SearchResult
import com.music.bitchord.data.model.Song
import com.music.bitchord.data.sources.TrackMatcher
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import java.net.InetSocketAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Choosing between the copies one catalogue holds of the same recording: which are tried, in what
 * order, and what happens when the first one cannot be served.
 */
class DesktopSourceMatchTest {

    private fun song(id: String, title: String, artist: String, duration: String, quality: String? = null) =
        Song(
            videoId = id,
            title = title,
            artist = artist,
            thumbnailUrl = "",
            durationText = duration,
            sourceQuality = quality,
        )

    private val target = song("yt1", "Shayar", "Prabhakar Raj", "4:08")

    @Test
    fun losslessGuestCannotDisplaceSoloOriginal() {
        val solo = target.copy(videoId = "original", sourceQuality = "HIGH")
        val duet = song("guest", "Shayar", "Prabhakar Raj, LarkZ", "4:07", "LOSSLESS")
        assertEquals(solo, DesktopSourceRegistry.preferred(listOf(duet, solo), target, true).first())
    }

    @Test
    fun crossSourceHiResRequiresTheSameRecording() {
        val solo = song("cd", "Dramaturgy", "Eve", "3:58", "LOSSLESS").copy(albumName = "Bunka")
        val request = TrackMatcher.targetOf(solo)
        fun answer(row: Song, depth: Int) = DesktopSourceRegistry.MatchedStream(
            TrackMatcher.rankedScored(listOf(row), request).single(),
            DesktopStream(row.videoId, DesktopStreamFormat(codec = "flac", bitDepth = depth)),
        )
        val cd = answer(solo, 16)
        val hi = solo.copy(videoId = "hi", sourceHiRes = true)
        for (row in listOf(hi.copy(albumName = "Hits"), hi.copy(artist = "Eve, Suis"))) {
            val other = answer(row, 24)
            assertEquals(cd, DesktopSourceRegistry.bestAvailable(listOf(other, cd)))
            assertEquals(cd, DesktopSourceRegistry.bestAvailable(listOf(cd, other)))
        }
        val remaster = answer(hi.copy(albumName = "Bunka [24-bit]"), 24)
        assertEquals(remaster, DesktopSourceRegistry.bestAvailable(listOf(cd, remaster)))
    }

    @Test
    fun unnamedRequestsNeverSearchExternalSources() = runBlocking {
        val original = DesktopLossless.otherNames
        var lookups = 0
        DesktopLossless.otherNames = { _, _, _ -> lookups++ }
        try {
            val solo = song("cd", "Dramaturgy", "Eve", "3:58")
            for (name in listOf("", "Unknown", " Unknown Artist ", "UNKNOWN ARTIST(S)")) {
                val asked = solo.copy(artist = name)
                assertTrue(DesktopLossless.matchRows("Test", asked, search = { lookups++; listOf(solo) }).isEmpty())
                assertTrue(DesktopSourceRegistry.preferred(listOf(solo), asked, true).isEmpty())
                assertEquals(0, lookups)
            }
            for (name in listOf("", "Unknown Artist")) {
                val uncredited = listOf(solo.copy(artist = name))
                assertTrue(DesktopLossless.matchRows("Test", solo, search = { uncredited }).isEmpty())
                assertTrue(DesktopSourceRegistry.preferred(uncredited, solo, true).isEmpty())
            }
        } finally {
            DesktopLossless.otherNames = original
        }
    }

    @Test
    fun renamedRowsRetainTheirMatchScore() = runBlocking {
        val original = DesktopLossless.otherNames
        DesktopLossless.otherNames = { _, _, emit -> emit(OriginalNames.Name("Some", "BOL4")) }
        try {
            val korean = song("yt", "썸 탈꺼야", "볼빨간사춘기", "3:01")
            val rows = listOf(song("cd", "Some", "BOL4", "3:01"))
            val match = DesktopLossless.scoredRows("Test", korean, search = { rows }).single()
            assertEquals(TrackMatcher.IdentityTier.EXACT_CREDIT, match.identityTier)
            assertEquals(165, match.score)
        } finally {
            DesktopLossless.otherNames = original
        }
    }

    @Test
    fun `a Hangul title is asked for, and a bracketed alias is the same artist`() {
        val korean = song("yt2", "밤편지", "아이유(IU)", "4:13")
        assertTrue("밤편지" in DesktopTrackMatcher.queries(korean))
        assertNotNull(DesktopTrackMatcher.best(listOf(song("a", "밤편지", "IU", "4:13")), korean))
    }

    @Test
    fun `a lossless miss is retried in English, within three seconds`() = runBlocking {
        val original = DesktopLossless.otherNames
        DesktopLossless.otherNames = { _, _, onCandidate -> onCandidate(OriginalNames.Name("Through the Night", "IU")) }
        try {
            val korean = song("yt2", "밤편지", "아이유(IU)", "4:13")
            val rows = listOf(
                song("far", "Through the Night", "IU", "4:20"),
                song("near", "Through the Night", "IU", "4:15"),
            )
            val found = DesktopLossless.matchRows("Test", korean, search = { rows })
            assertEquals(listOf("near"), found.map { it.videoId })
            assertTrue(DesktopLossless.matchRows("Test", korean, search = { rows.take(1) }).isEmpty())
        } finally {
            DesktopLossless.otherNames = original
        }
    }

    @Test
    fun `a live lookup leaves Claude out, and an untimed retry must credit the queued artist`() = runBlocking {
        val original = DesktopLossless.otherNames
        var claudeAllowed: Boolean? = null
        DesktopLossless.otherNames = { _, allowClaude, onCandidate ->
            claudeAllowed = allowClaude
            onCandidate(OriginalNames.Name("Through the Night", "IU"))
        }
        try {
            val untimed = song("yt2", "밤편지", "아이유(IU)", "")
            val uncredited = song("x", "Through the Night", "", "4:13")
            val credited = song("y", "Through the Night", "IU", "4:13")
            assertTrue(DesktopLossless.matchRows("Test", untimed, search = { listOf(uncredited) }, allowClaude = false).isEmpty())
            assertEquals(false, claudeAllowed)
            assertEquals(
                listOf("y"),
                DesktopLossless.matchRows("Test", untimed, search = { listOf(credited) }).map { it.videoId },
            )
            assertEquals(true, claudeAllowed)
        } finally {
            DesktopLossless.otherNames = original
        }
    }

    @Test
    fun `an Inst take is not the vocal, and a one-letter artist still has to match`() {
        val vocal = song("yt3", "Song", "V", "3:00")
        assertNull(DesktopTrackMatcher.best(listOf(song("i", "Song (Inst.)", "V", "3:00")), vocal))
        assertNull(DesktopTrackMatcher.best(listOf(song("o", "Song", "Somebody", "3:00")), vocal))
        assertNotNull(DesktopTrackMatcher.best(listOf(song("v", "Song", "V", "3:00")), vocal))
    }

    @Test
    fun `every copy of the recording is ranked, not just the best one`() {
        val candidates = listOf(
            song("a", "Shayar", "Prabhakar Raj", "4:08"),
            song("b", "Shayar", "Prabhakar Raj, LarkZ", "4:07"),
            song("c", "Something Else", "Prabhakar Raj", "4:08"),
        )
        val ranked = DesktopTrackMatcher.ranked(candidates, target)
        assertEquals(listOf("a", "b"), ranked.map { it.videoId })
    }

    @Test
    fun `a lossless copy is opened before a lossy one when lossless is wanted`() {
        val candidates = listOf(
            song("ytm", "Shayar", "Prabhakar Raj", "4:08", "HIGH"),
            song("tidal", "Shayar", "Prabhakar Raj", "4:07", "LOSSLESS"),
            song("js", "Shayar", "Prabhakar Raj, LarkZ", "4:06", "HIGH"),
        )
        val ordered = DesktopSourceRegistry.preferred(candidates, target, wantsLossless = true)
        assertEquals("tidal", ordered.first().videoId)
    }

    @Test
    fun `without a lossless request the matcher's own confidence order stands`() {
        val candidates = listOf(
            song("ytm", "Shayar", "Prabhakar Raj", "4:08", "HIGH"),
            song("tidal", "Shayar", "Prabhakar Raj", "4:08", "LOSSLESS"),
        )
        val ordered = DesktopSourceRegistry.preferred(candidates, target, wantsLossless = false)
        assertEquals("ytm", ordered.first().videoId)
    }

    @Test
    fun `rows that disagree on runtime drop out while any row agrees`() {
        val candidates = listOf(
            song("long", "Shayar", "Prabhakar Raj", "4:30"),
            song("same", "Shayar", "Prabhakar Raj", "4:08"),
        )
        val ordered = DesktopSourceRegistry.preferred(candidates, target, wantsLossless = false)
        assertEquals(listOf("same"), ordered.map { it.videoId })
    }

    @Test
    fun `a free-text Hi-Res label is believed when the addon states no codec`() = runBlocking {
        withAddon(
            search = """
                {"tracks":[{"id":"tidal:1","title":"Shayar","artist":"Prabhakar Raj",
                  "duration":247.0,"audioQuality":"HI_RES_LOSSLESS","format":"dash"}]}
            """.trimIndent(),
            streams = mapOf(
                // What a live Tidal Hi-Res row answers: a manifest URL and words, nothing else.
                "/stream/tidal:1" to (
                    200 to """{"url":"https://im-fa.manifest.tidal.com/1/manifests/abc",
                        "format":"dash","quality":"Tidal · Hi-Res FLAC (DASH)",
                        "streamQuality":"[Tidal] HI_RES_LOSSLESS"}"""
                    ),
            ),
        ) { config ->
            val matched = DesktopAddonSource.matches(config, target).single()
            val stream = DesktopAddonSource.stream(config, matched, "LOSSLESS").getOrThrow()
            assertNotNull(stream)
            assertTrue(stream.format.isLossless, "a Hi-Res FLAC row must not read as lossy")
        }
    }

    @Test
    fun `a copy that will not stream does not write off the whole source`() = runBlocking {
        withAddon(
            search = """
                {"tracks":[{"id":"ytm:1","title":"Shayar","artist":"Prabhakar Raj",
                  "duration":248.0,"audioQuality":"HIGH"},
                 {"id":"tidal:1","title":"Shayar","artist":"Prabhakar Raj",
                  "duration":247.0,"audioQuality":"LOSSLESS"}]}
            """.trimIndent(),
            streams = mapOf(
                "/stream/ytm:1" to (502 to """{"error":"upstream failed"}"""),
                "/stream/tidal:1" to (
                    200 to """{"url":"https://example.invalid/a.flac","codec":"flac",
                        "quality":"FLAC 24-bit 96 kHz","encrypted":"none"}"""
                    ),
            ),
        ) { config ->
            val ordered = DesktopSourceRegistry.preferred(
                DesktopAddonSource.matches(config, target),
                target,
                wantsLossless = true,
            )
            // The lossless row leads, and the broken one no longer stands in front of it.
            assertEquals("tidal:1", DesktopAddonSource.parseTrack(ordered.first().videoId)?.trackId)
            val stream = DesktopAddonSource.stream(config, ordered.first(), "LOSSLESS").getOrThrow()
            assertNotNull(stream)
            assertTrue(stream.format.isLossless)
        }
    }

    @Test
    fun `an addon saying encrypted none is not saying DRM`() = runBlocking {
        withAddon(
            search = """
                {"tracks":[{"id":"t1","title":"Shayar","artist":"Prabhakar Raj",
                  "duration":248.0,"audioQuality":"LOSSLESS"}]}
            """.trimIndent(),
            streams = mapOf(
                "/stream/t1" to (
                    200 to """{"url":"https://example.invalid/a.flac","codec":"flac","encrypted":"none"}"""
                    ),
            ),
        ) { config ->
            val matched = DesktopAddonSource.matches(config, target).single()
            assertNotNull(DesktopAddonSource.stream(config, matched, "LOSSLESS").getOrThrow())
        }
    }

    @Test
    fun `a prefixed id no source owns is not taken for a YouTube id`() = runBlocking {
        val foreign = song("legacy:abc123", "Shayar", "Prabhakar Raj", "4:08")
        // resolve and resolveLive search YouTube for any row without a YouTube original.
        assertFalse(DesktopSourceRegistry.hasYouTubeOriginal(foreign))
        assertNull(DesktopSourceRegistry.youTubeIdentity(foreign))
        assertTrue(DesktopSourceRegistry.hasYouTubeOriginal(target))
    }

    @Test
    fun `robot by hangul artist skips unrelated tracks and matches spaced lee young ji via lee youngji`() = runBlocking {
        val original = DesktopLossless.otherNames
        DesktopLossless.otherNames = { _, _, onCandidate -> onCandidate(OriginalNames.Name("ROBOT", "LEE YOUNGJI")) }
        try {
            val robot = song("yt-robot", "ROBOT", "이영지", "3:30")
            val found = DesktopLossless.matchRows(
                label = "Tidal",
                song = robot,
                search = { query ->
                    when (query.lowercase()) {
                        "robot" -> listOf(song("wrong", "Robot", "Trip Lee", "3:30"))
                        "robot lee youngji" -> listOf(
                            song("wrong-trip", "Robot", "Trip Lee", "3:30"),
                            song("right-robot", "ROBOT", "Lee Young Ji", "3:30"),
                        )
                        else -> emptyList()
                    }
                },
            )
            assertEquals(listOf("right-robot"), found.map { it.videoId })
        } finally {
            DesktopLossless.otherNames = original
        }
    }

    private suspend fun withAddon(
        search: String,
        streams: Map<String, Pair<Int, String>>,
        block: suspend (DesktopSourceConfig) -> Unit,
    ) {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.start()
        try {
            val base = "http://127.0.0.1:${server.address.port}"
            server.respond("/manifest.json", 200, """{"id":"demo","name":"Demo","resources":["search","stream"]}""")
            server.respond("/search", 200, search)
            streams.forEach { (path, answer) -> server.respond(path, answer.first, answer.second) }
            block(DesktopSourceConfig("addon-match", DesktopSourceKind.ADDON, baseUrl = base))
        } finally {
            server.stop(0)
        }
    }

    private fun HttpServer.respond(path: String, code: Int, body: String) {
        createContext(path) { exchange ->
            val bytes = body.toByteArray()
            exchange.sendResponseHeaders(code, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
    }
}
