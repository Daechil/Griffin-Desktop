package com.music.bitchord.data.spotify

import com.music.bitchord.data.Http
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/** A Spotify playlist's page id in the detail stack: this plus the playlist id (or [SpotifyLibrary.LIKED_ID]). */
const val SPOTIFY_PAGE_PREFIX = "spotify:playlist:"

data class SpotifyPlaylist(
    val id: String,
    val name: String,
    val owner: String?,
    val imageUrl: String?,
)

data class SpotifyTrack(
    val id: String,
    val title: String,
    val artist: String,
    val album: String?,
    val durationMs: Int,
    val imageUrl: String?,
)

object SpotifyLibrary {
    /** The web player's bearer, and its client token when there is one. */
    class Tokens(val bearer: String, val clientToken: String?)

    /**
     * Where the tokens come from: the phone mints them in a WebView, the desktop in JavaFX's.
     * Null tokens mean signed out or expired.
     */
    fun interface Auth {
        suspend fun tokens(): Tokens?
    }

    /** Installed by each application at start-up; until then every call fails as signed out. */
    @Volatile
    var auth: Auth? = null

    private const val GQL = "https://api-partner.spotify.com/pathfinder/v2/query"
    private const val LIBRARY = "973e511ca44261fda7eebac8b653155e7caee3675abb4fb110cc1b8c78b091c3"
    private const val PLAYLIST = "346811f856fb0b7e4f6c59f8ebea78dd081c6e2fb01b77c954b26259d5fc6763"
    /** The pseudo-playlist id for the Liked Songs collection, which has no playlist uri. */
    const val LIKED_ID = "liked"
    /** Spotify's own Liked Songs artwork, the purple heart; the collection has no cover of its own. */
    private const val LIKED_COVER = "https://misc.scdn.co/liked-songs/liked-songs-640.png"
    private const val LIKED = "087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240"
    /** The phone's canvas client sent this one; kept so its requests look unchanged. */
    private const val USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/122.0.0.0 Safari/537.36"
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }
    private val mediaType = "application/json; charset=utf-8".toMediaType()

    private val NO_OP_ON_PAGE: (List<SpotifyTrack>) -> Unit = {}

    // KO: reopening the library or a playlist within this long reuses the last answer
    // instead of paging Spotify again. Only complete, non-empty successes are kept.
    private const val CACHE_TTL_MS = 10 * 60 * 1000L
    private const val MAX_CACHED_PLAYLISTS = 32

    private class Cached<T>(val value: T, val at: Long)

    @Volatile private var playlistsCache: Cached<List<SpotifyPlaylist>>? = null
    /** Access-ordered, so the least recently opened playlist is the one dropped. Guarded by itself. */
    private val tracksCache = object : LinkedHashMap<String, Cached<List<SpotifyTrack>>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Cached<List<SpotifyTrack>>>) =
            size > MAX_CACHED_PLAYLISTS
    }
    private val coverCache = ConcurrentHashMap<String, Cached<String>>()
    /** Bumped by [clearCache], so a fetch that started before it (another account's) is not stored after it. */
    private val generation = AtomicInteger(0)

    // Test seams; production uses the network and the wall clock.
    internal var clock: () -> Long = System::currentTimeMillis
    internal var playlistsSource: suspend () -> List<SpotifyPlaylist> = { fetchPlaylists() }
    internal var tracksSource: suspend (String, (List<SpotifyTrack>) -> Unit) -> List<SpotifyTrack> =
        { id, onPage -> fetchTracks(id, onPage) }
    internal var coverSource: suspend (String) -> String? = { fetchCover(it) }

    private fun <T> Cached<T>.fresh(): T? = value.takeIf { clock() - at < CACHE_TTL_MS }

    /** Drops every cached playlist list, track list and cover — on sign-out or an account change. */
    fun clearCache() {
        generation.incrementAndGet()
        playlistsCache = null
        synchronized(tracksCache) { tracksCache.clear() }
        coverCache.clear()
    }

    /** Every playlist in the library, however many pages it takes; cached for [CACHE_TTL_MS]. */
    suspend fun playlists(forceRefresh: Boolean = false): List<SpotifyPlaylist> {
        if (!forceRefresh) playlistsCache?.fresh()?.let { return it }
        val gen = generation.get()
        val result = playlistsSource()
        if (result.isNotEmpty() && gen == generation.get()) playlistsCache = Cached(result, clock())
        return result
    }

    /**
     * Every track of a playlist, however long; cached for [CACHE_TTL_MS]. [onPage] gets the
     * running list after each page, so a thousand-song playlist fills in as it loads rather
     * than appearing all at once at the end — and the whole list once on a cache hit.
     */
    suspend fun tracks(
        playlistId: String,
        forceRefresh: Boolean = false,
        onPage: (List<SpotifyTrack>) -> Unit = NO_OP_ON_PAGE,
    ): List<SpotifyTrack> {
        if (!forceRefresh) {
            synchronized(tracksCache) { tracksCache[playlistId]?.fresh() }?.let { cached ->
                if (onPage !== NO_OP_ON_PAGE) onPage(cached)
                return cached
            }
        }
        val gen = generation.get()
        val result = tracksSource(playlistId, onPage)
        if (result.isNotEmpty() && gen == generation.get()) {
            synchronized(tracksCache) { tracksCache[playlistId] = Cached(result, clock()) }
        }
        return result
    }

    /**
     * The playlist's cover at its largest; cached for [CACHE_TTL_MS]. The library list only
     * carries a thumbnail, which looks soft once it fills a playlist page's header, so the
     * page asks for the real image after it opens.
     */
    suspend fun cover(playlistId: String, forceRefresh: Boolean = false): String? {
        if (!forceRefresh) coverCache[playlistId]?.fresh()?.let { return it }
        val gen = generation.get()
        val result = coverSource(playlistId)
        if (result != null && gen == generation.get()) coverCache[playlistId] = Cached(result, clock())
        return result
    }

    private suspend fun fetchPlaylists(): List<SpotifyPlaylist> = withContext(Dispatchers.IO) {
        val headers = authHeaders()
        val collected = mutableListOf<SpotifyPlaylist>()
        var offset = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            val (items, total, raw) = playlistPage(headers, offset)
            collected += items
            offset += raw
            if (raw == 0 || offset >= total) break
        }
        // Liked Songs is not a playlist to Spotify's library query, so it is
        // always offered first rather than depending on it turning up there.
        listOf(SpotifyPlaylist(id = LIKED_ID, name = "Liked Songs", owner = null, imageUrl = LIKED_COVER)) + collected
    }

    private suspend fun fetchTracks(
        playlistId: String,
        onPage: (List<SpotifyTrack>) -> Unit,
    ): List<SpotifyTrack> = withContext(Dispatchers.IO) {
        val headers = authHeaders()
        val pages = mutableListOf<List<SpotifyTrack>>()
        var totalCollected = 0
        var offset = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            val (items, total, raw) = if (playlistId == LIKED_ID) {
                likedPage(headers, offset)
            } else {
                trackPage(headers, playlistId, offset)
            }
            if (items.isNotEmpty()) {
                pages += items
                totalCollected += items.size
            }
            offset += raw
            if (onPage !== NO_OP_ON_PAGE) {
                val snapshot: List<SpotifyTrack> = when (pages.size) {
                    0 -> emptyList()
                    1 -> pages[0]
                    else -> PagedTrackList(pages.toList(), totalCollected)
                }
                onPage(snapshot)
            }
            if (raw == 0 || offset >= total) break
        }
        when (pages.size) {
            0 -> emptyList()
            1 -> pages[0]
            else -> ArrayList<SpotifyTrack>(totalCollected).apply { pages.forEach(::addAll) }
        }
    }

    private fun playlistPage(headers: Map<String, String>, offset: Int): Triple<List<SpotifyPlaylist>, Int, Int> {
        val variables = buildJsonObject {
            putJsonArray("filters") { add("Playlists") }
            put("order", null as String?)
            put("textFilter", "")
            putJsonArray("features") {
                add("LIKED_SONGS")
                add("YOUR_EPISODES_V2")
                add("PRERELEASES")
                add("EVENTS")
            }
            put("limit", 50)
            put("offset", offset)
            put("flatten", true)
            putJsonArray("expandedFolders") {}
            put("folderUri", null as String?)
            put("includeFoldersWhenFlattening", false)
        }
        return parsePlaylistPage(gql("libraryV3", LIBRARY, variables, headers))
    }

    private fun trackPage(
        headers: Map<String, String>,
        playlistId: String,
        offset: Int,
    ): Triple<List<SpotifyTrack>, Int, Int> {
        val variables = buildJsonObject {
            put("uri", "spotify:playlist:$playlistId")
            put("offset", offset)
            put("limit", 100)
            put("enableWatchFeedEntrypoint", false)
        }
        return parseTrackPage(gql("fetchPlaylist", PLAYLIST, variables, headers))
    }

    private suspend fun fetchCover(playlistId: String): String? = withContext(Dispatchers.IO) {
        if (playlistId == LIKED_ID) return@withContext LIKED_COVER
        val variables = buildJsonObject {
            put("uri", "spotify:playlist:$playlistId")
            put("offset", 0)
            put("limit", 1)
            put("enableWatchFeedEntrypoint", false)
        }
        val root = gql("fetchPlaylist", PLAYLIST, variables, authHeaders())
        largestSource(root.obj("data")?.obj("playlistV2")?.obj("images"))
    }

    private fun likedPage(headers: Map<String, String>, offset: Int): Triple<List<SpotifyTrack>, Int, Int> {
        val variables = buildJsonObject {
            put("offset", offset)
            put("limit", 100)
        }
        return parseLikedPage(gql("fetchLibraryTracks", LIKED, variables, headers))
    }

    private suspend fun authHeaders(): Map<String, String> {
        val tokens = auth?.tokens()
            ?: throw IllegalStateException("Spotify sign-in expired")
        return buildMap {
            put("Authorization", "Bearer ${tokens.bearer}")
            put("Accept", "application/json")
            put("app-platform", "WebPlayer")
            put("Origin", "https://open.spotify.com")
            put("Referer", "https://open.spotify.com/")
            put("User-Agent", USER_AGENT)
            tokens.clientToken?.let { put("Client-Token", it) }
        }
    }

    private fun gql(operation: String, hash: String, variables: JsonObject, headers: Map<String, String>): JsonObject {
        val body = buildJsonObject {
            put("variables", variables)
            put("operationName", operation)
            putJsonObject("extensions") {
                putJsonObject("persistedQuery") {
                    put("version", 1)
                    put("sha256Hash", hash)
                }
            }
        }
        val request = Request.Builder()
            .url(GQL)
            .post(body.toString().toRequestBody(mediaType))
            .apply { headers.forEach { (name, value) -> header(name, value) } }
            .build()
        val text = Http.client.newCall(request).execute().use { response ->
            val payload = response.body.string()
            if (!response.isSuccessful) {
                throw IllegalStateException("Spotify $operation failed (${response.code})")
            }
            payload
        }
        val root = json.parseToJsonElement(text).jsonObject
        val error = root.arr("errors")?.firstOrNull()?.jsonObject?.str("message")
        if (!error.isNullOrBlank()) throw IllegalStateException(error)
        return root
    }
}

/** The playlists kept, the library's total, and how many entries the page held before filtering. */
internal fun parsePlaylistPage(root: JsonObject): Triple<List<SpotifyPlaylist>, Int, Int> {
    val library = root.obj("data")?.obj("me")?.obj("libraryV3")
        ?: throw IllegalStateException("Spotify library response was empty")
    val rawItems = library.arr("items").orEmpty()
    val items = rawItems.mapNotNull { element ->
        val wrapper = element.jsonObject.obj("item") ?: return@mapNotNull null
        val typeName = wrapper.str("__typename").orEmpty()
        if (!typeName.contains("Playlist", ignoreCase = true)) return@mapNotNull null
        val data = wrapper.obj("data") ?: return@mapNotNull null
        if (data.str("__typename") != "Playlist") return@mapNotNull null
        val uri = wrapper.str("_uri") ?: return@mapNotNull null
        val name = data.str("name").orEmpty()
        if (name.isBlank()) return@mapNotNull null
        SpotifyPlaylist(
            id = uri.substringAfterLast(":"),
            name = name,
            owner = data.obj("ownerV2")?.obj("data")?.str("name"),
            imageUrl = coverUrl(data.obj("images")),
        )
    }
    return Triple(items, library.int("totalCount") ?: rawItems.size, rawItems.size)
}

/** The tracks kept, the playlist's total, and how many entries the page held before filtering. */
internal fun parseTrackPage(root: JsonObject): Triple<List<SpotifyTrack>, Int, Int> {
    val playlist = root.obj("data")?.obj("playlistV2")
        ?: throw IllegalStateException("Spotify playlist response was empty")
    // KO: a private or deleted playlist comes back as a playlist with no content ("NotFound").
    val content = playlist.obj("content")
        ?: throw SpotifyUnavailableException("Spotify playlist not found (${playlist.str("__typename")})")
    val rawItems = content.arr("items").orEmpty()
    val items = rawItems.mapNotNull { element ->
        val data = element.jsonObject.obj("itemV2")?.obj("data") ?: return@mapNotNull null
        val title = data.str("name").orEmpty()
        if (title.isBlank()) return@mapNotNull null
        val uri = data.str("uri") ?: data.str("_uri") ?: return@mapNotNull null
        val artist = data.obj("artists")?.arr("items").orEmpty().mapNotNull { artist ->
            artist.jsonObject.obj("profile")?.str("name")?.takeIf { it.isNotBlank() }
        }.joinToString(", ")
        val album = data.obj("albumOfTrack")
        SpotifyTrack(
            id = spotifyTrackId(uri),
            title = title,
            artist = artist,
            album = album?.str("name"),
            // KO: Spotify's playlist items carry "trackDuration" now (Liked Songs already read it);
            // reading only "duration" left every playlist track at 0, and matching without lengths.
            durationMs = (data.obj("trackDuration") ?: data.obj("duration"))?.int("totalMilliseconds") ?: 0,
            imageUrl = album?.obj("coverArt")?.arr("sources")?.lastUrl(),
        )
    }
    return Triple(items, content.int("totalCount") ?: rawItems.size, rawItems.size)
}

/** The Liked Songs page: `me.library.tracks`, each entry wrapping the track under `track`. */
internal fun parseLikedPage(root: JsonObject): Triple<List<SpotifyTrack>, Int, Int> {
    val tracks = root.obj("data")?.obj("me")?.obj("library")?.obj("tracks")
        ?: throw IllegalStateException("Spotify liked songs response was empty")
    val rawItems = tracks.arr("items").orEmpty()
    val items = rawItems.mapNotNull { element ->
        val wrapper = element.jsonObject.obj("track") ?: return@mapNotNull null
        val data = wrapper.obj("data") ?: return@mapNotNull null
        val title = data.str("name").orEmpty()
        if (title.isBlank()) return@mapNotNull null
        val uri = wrapper.str("_uri") ?: data.str("uri") ?: return@mapNotNull null
        val album = data.obj("albumOfTrack")
        SpotifyTrack(
            id = spotifyTrackId(uri),
            title = title,
            artist = data.obj("artists")?.arr("items").orEmpty().mapNotNull { artist ->
                artist.jsonObject.obj("profile")?.str("name")?.takeIf { it.isNotBlank() }
            }.joinToString(", "),
            album = album?.str("name"),
            durationMs = (data.obj("trackDuration") ?: data.obj("duration"))?.int("totalMilliseconds") ?: 0,
            imageUrl = album?.obj("coverArt")?.arr("sources")?.lastUrl(),
        )
    }
    return Triple(items, tracks.int("totalCount") ?: rawItems.size, rawItems.size)
}

/**
 * The widest source of an image's first entry. Spotify lists a playlist's
 * sizes in no fixed order — a 60px thumbnail can come last — so the list is
 * read by width rather than by position.
 */
private fun largestSource(images: JsonObject?): String? =
    images?.arr("items")?.firstOrNull()?.jsonObject?.arr("sources")
        ?.mapNotNull { source ->
            val url = source.jsonObject.str("url") ?: return@mapNotNull null
            url to (source.jsonObject.int("width") ?: 0)
        }
        ?.maxByOrNull { it.second }
        ?.first

private fun coverUrl(images: JsonObject?): String? = largestSource(images)

private fun JsonArray.lastUrl(): String? =
    mapNotNull { it.jsonObject.str("url") }.lastOrNull()

private fun JsonObject.obj(key: String): JsonObject? =
    this[key]?.takeIf { it !is JsonNull }?.let { runCatching { it.jsonObject }.getOrNull() }

private fun JsonObject.arr(key: String): JsonArray? =
    this[key]?.takeIf { it !is JsonNull }?.let { runCatching { it.jsonArray }.getOrNull() }

private fun JsonObject.str(key: String): String? =
    this[key]?.takeIf { it !is JsonNull }?.jsonPrimitive?.contentOrNull

private fun JsonObject.int(key: String): Int? =
    this[key]?.takeIf { it !is JsonNull }?.jsonPrimitive?.intOrNull

/**
 * KO: a playlist entry's id. A track's is its own; a local file's uri ends in its length
 * ("spotify:local:artist:album:title:212"), so files of one length would share an id —
 * and a song picked for one would turn up for the other — and is kept whole. An episode
 * keeps an "episode:" mark, so it is not looked for as a song.
 */
internal fun spotifyTrackId(uri: String): String = when {
    uri.startsWith("spotify:local:") -> "local:" + uri.removePrefix("spotify:local:")
    uri.startsWith("spotify:episode:") -> "episode:" + uri.removePrefix("spotify:episode:")
    else -> uri.substringAfterLast(":")
}

/**
 * Immutable page-backed [List] view so [SpotifyLibrary.tracks] can report
 * running progress after each page without copying all previously fetched
 * elements on every page.
 */
private class PagedTrackList(
    private val pages: List<List<SpotifyTrack>>,
    override val size: Int,
) : AbstractList<SpotifyTrack>() {
    override fun get(index: Int): SpotifyTrack {
        if (index < 0 || index >= size) {
            throw IndexOutOfBoundsException("Index: $index, Size: $size")
        }
        var remaining = index
        for (page in pages) {
            if (remaining < page.size) return page[remaining]
            remaining -= page.size
        }
        throw IndexOutOfBoundsException("Index: $index, Size: $size")
    }

    override fun iterator(): Iterator<SpotifyTrack> = object : Iterator<SpotifyTrack> {
        private var pageIndex = 0
        private var itemIndex = 0

        override fun hasNext(): Boolean {
            while (pageIndex < pages.size && itemIndex >= pages[pageIndex].size) {
                pageIndex++
                itemIndex = 0
            }
            return pageIndex < pages.size
        }

        override fun next(): SpotifyTrack {
            if (!hasNext()) throw NoSuchElementException()
            return pages[pageIndex][itemIndex++]
        }
    }
}
