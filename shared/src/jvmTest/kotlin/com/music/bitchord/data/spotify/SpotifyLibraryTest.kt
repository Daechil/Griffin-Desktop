package com.music.bitchord.data.spotify

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SpotifyLibraryTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun playlistsIncludeFolderLeaves() {
        val root = json.parseToJsonElement(
            """
            {"data":{"me":{"libraryV3":{"totalCount":1,"items":[
              {"item":{"__typename":"PlaylistResponseWrapper","_uri":"spotify:playlist:abc","data":{
                "__typename":"Playlist","name":"Road","ownerV2":{"data":{"name":"Amit"}},
                "images":{"items":[{"sources":[{"url":"https://i.scdn.co/x"}]}]}
              }}}
            ]}}}}
            """.trimIndent(),
        ).jsonObject
        val (items, total) = parsePlaylistPage(root)
        assertEquals(1, total)
        assertEquals("abc", items.single().id)
        assertEquals("Road", items.single().name)
        assertEquals("Amit", items.single().owner)
        assertEquals("https://i.scdn.co/x", items.single().imageUrl)
    }

    @Test
    fun tracksReadTrackDuration() {
        // KO: playlist items now carry "trackDuration"; reading only "duration" gave 0.
        val root = json.parseToJsonElement(
            """
            {"data":{"playlistV2":{"content":{"totalCount":1,"items":[
              {"itemV2":{"data":{
                "name":"Song","uri":"spotify:track:t1",
                "artists":{"items":[{"uri":"spotify:artist:a","profile":{"name":"Artist"}}]},
                "trackDuration":{"totalMilliseconds":272000}
              }}}
            ]}}}}
            """.trimIndent(),
        ).jsonObject
        assertEquals(272000, parseTrackPage(root).first.single().durationMs)
    }

    @Test
    fun tracksReadTitleArtistAndDuration() {
        val root = json.parseToJsonElement(
            """
            {"data":{"playlistV2":{"content":{"totalCount":1,"items":[
              {"itemV2":{"data":{
                "name":"Song","uri":"spotify:track:t1",
                "artists":{"items":[{"uri":"spotify:artist:a","profile":{"name":"Artist"}}]},
                "albumOfTrack":{"name":"Album","coverArt":{"sources":[{"url":"https://img"}]}},
                "duration":{"totalMilliseconds":180000}
              }}}
            ]}}}}
            """.trimIndent(),
        ).jsonObject
        val track = parseTrackPage(root).first.single()
        assertEquals("t1", track.id)
        assertEquals("Song", track.title)
        assertEquals("Artist", track.artist)
        assertEquals("Album", track.album)
        assertEquals(180000, track.durationMs)
        assertEquals("https://img", track.imageUrl)
    }

    @Test
    fun playlistIdsComeFromLinksAndUris() {
        val id = "37i9dQZF1DXcBWIGoYBM5M"
        assertEquals(id, SpotifyImporter.extractPlaylistId("https://open.spotify.com/playlist/$id"))
        assertEquals(id, SpotifyImporter.extractPlaylistId("  https://open.spotify.com/playlist/$id?si=abc123  "))
        assertEquals(id, SpotifyImporter.extractPlaylistId("https://open.spotify.com/intl-id/playlist/$id"))
        assertEquals(id, SpotifyImporter.extractPlaylistId("spotify:playlist:$id"))
        assertNull(SpotifyImporter.extractPlaylistId("https://open.spotify.com/album/$id"))
        assertNull(SpotifyImporter.extractPlaylistId("https://notspotify.com/playlist/$id"))
        assertNull(SpotifyImporter.extractPlaylistId("ftp://open.spotify.com/playlist/$id"))
        assertNull(SpotifyImporter.extractPlaylistId("https://open.spotify.com/playlist/short"))
        assertNull(SpotifyImporter.extractPlaylistId(""))
    }

    @Test
    fun localFilesOfOneLengthKeepTheirOwnIdsAndEpisodesAreMarked() {
        val root = json.parseToJsonElement(
            """
            {"data":{"playlistV2":{"content":{"totalCount":4,"items":[
              {"itemV2":{"data":{"name":"Song","uri":"spotify:track:t1"}}},
              {"itemV2":{"data":{"name":"Mine A","uri":"spotify:local:Me:Demo:Mine+A:212"}}},
              {"itemV2":{"data":{"name":"Mine B","uri":"spotify:local:Me:Demo:Mine+B:212"}}},
              {"itemV2":{"data":{"name":"Talk","uri":"spotify:episode:e9"}}}
            ]}}}}
            """.trimIndent(),
        ).jsonObject
        val ids = parseTrackPage(root).first.map { it.id }
        assertEquals(listOf("t1", "local:Me:Demo:Mine+A:212", "local:Me:Demo:Mine+B:212", "episode:e9"), ids)
    }

    @Test
    fun aPrivateOrDeletedPlaylistSaysSo() {
        val root = json.parseToJsonElement(
            """{"data":{"playlistV2":{"__typename":"NotFound"}}}""",
        ).jsonObject
        val error = kotlin.runCatching { parseTrackPage(root) }.exceptionOrNull()
        kotlin.test.assertIs<SpotifyUnavailableException>(error)
        assertEquals(SpotifyErrors.Kind.UNAVAILABLE, SpotifyErrors.kind(error))
    }

    @Test
    fun anImportLeavesEpisodesOut() {
        kotlin.test.assertTrue(isEpisodeUri("spotify:episode:e9"))
        kotlin.test.assertFalse(isEpisodeUri("spotify:track:t1"))
        kotlin.test.assertFalse(isEpisodeUri("spotify:local:Me:Demo:Mine:212"))
        kotlin.test.assertFalse(isEpisodeUri(null))
    }

    /** Runs [block] against fake sources that count their calls, restoring the real ones after. */
    private fun withFakeSources(block: suspend (calls: IntArray, now: LongArray) -> Unit) {
        val clock = SpotifyLibrary.clock
        val playlists = SpotifyLibrary.playlistsSource
        val tracks = SpotifyLibrary.tracksSource
        val cover = SpotifyLibrary.coverSource
        val calls = IntArray(3)
        val now = longArrayOf(0L)
        try {
            SpotifyLibrary.clearCache()
            SpotifyLibrary.clock = { now[0] }
            SpotifyLibrary.playlistsSource = { calls[0]++; listOf(SpotifyPlaylist("p1", "Road", null, null)) }
            SpotifyLibrary.tracksSource = { id, onPage ->
                calls[1]++
                listOf(SpotifyTrack("t-$id", "Song", "Artist", null, 1000, null)).also(onPage)
            }
            SpotifyLibrary.coverSource = { calls[2]++; "https://i.scdn.co/$it" }
            runBlocking { block(calls, now) }
        } finally {
            SpotifyLibrary.clock = clock
            SpotifyLibrary.playlistsSource = playlists
            SpotifyLibrary.tracksSource = tracks
            SpotifyLibrary.coverSource = cover
            SpotifyLibrary.clearCache()
        }
    }

    @Test
    fun aSecondLookWithinTheTtlIsServedFromTheCache() = withFakeSources { calls, now ->
        repeat(2) {
            SpotifyLibrary.playlists()
            SpotifyLibrary.tracks("p1")
            SpotifyLibrary.cover("p1")
        }
        assertEquals(listOf(1, 1, 1), calls.toList())
        var pages = 0
        val cached = SpotifyLibrary.tracks("p1") { pages++ }
        assertEquals(1, pages)
        assertEquals("t-p1", cached.single().id)
        assertEquals(1, calls[1])
        // Past the TTL, the network is asked again.
        now[0] = 10 * 60 * 1000L
        SpotifyLibrary.tracks("p1")
        assertEquals(2, calls[1])
    }

    @Test
    fun clearCacheMakesTheNextLookFetchAgain() = withFakeSources { calls, _ ->
        SpotifyLibrary.playlists()
        SpotifyLibrary.tracks("p1")
        SpotifyLibrary.cover("p1")
        SpotifyLibrary.clearCache()
        SpotifyLibrary.playlists()
        SpotifyLibrary.tracks("p1")
        SpotifyLibrary.cover("p1")
        assertEquals(listOf(2, 2, 2), calls.toList())
    }

    @Test
    fun forceRefreshSkipsTheCache() = withFakeSources { calls, _ ->
        SpotifyLibrary.playlists()
        SpotifyLibrary.tracks("p1")
        SpotifyLibrary.cover("p1")
        SpotifyLibrary.playlists(forceRefresh = true)
        SpotifyLibrary.tracks("p1", forceRefresh = true)
        SpotifyLibrary.cover("p1", forceRefresh = true)
        assertEquals(listOf(2, 2, 2), calls.toList())
    }

    @Test
    fun anEmptyOrFailedAnswerIsNotCached() = withFakeSources { calls, _ ->
        SpotifyLibrary.tracksSource = { _, _ -> calls[1]++; emptyList() }
        SpotifyLibrary.tracks("empty")
        SpotifyLibrary.tracks("empty")
        assertEquals(2, calls[1])
        SpotifyLibrary.playlistsSource = { calls[0]++; error("offline") }
        repeat(2) { runCatching { SpotifyLibrary.playlists() } }
        assertEquals(2, calls[0])
    }
}
