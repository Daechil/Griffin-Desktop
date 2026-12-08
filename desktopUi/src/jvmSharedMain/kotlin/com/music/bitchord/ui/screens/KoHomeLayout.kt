package com.music.bitchord.ui.screens

// KO: home sections the listener can hide, reorder and add their own playlists to.
// The store is handed in by the app, and an untouched layout leaves the feed exactly as is.

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import com.music.bitchord.data.innertube.PodcastShelf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.music.bitchord.data.YtMusicRepository
import com.music.bitchord.data.model.HomeShelf
import com.music.bitchord.data.model.ShelfItem
import com.music.bitchord.data.spotify.SPOTIFY_PAGE_PREFIX
import com.music.bitchord.data.spotify.SpotifyImporter
import com.music.bitchord.data.spotify.SpotifyLibrary
import com.music.bitchord.data.spotify.SpotifyPlaylist
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.URI

/** The home feed's known sections, matched by their titles in English and Korean. */
enum class HomeSection(val english: String, val korean: String, vararg aliases: String) {
    RECENTS("Recents", "최근 재생", "Recently played", "최근", "최근에 재생한 음악"),
    FOR_YOU("For you", "나를 위한 추천", "Recommended for you"),
    ALBUMS("Albums & singles", "앨범 및 싱글", "Albums and singles", "New albums & singles", "New albums and singles", "최신 앨범 및 싱글"),
    POPULAR("Trending", "인기", "인기 급상승", "Popular"),
    LISTEN_AGAIN("Listen again", "다시 듣기"),
    LIBRARY("From your library", "내 보관함에 있는 음악", "내 보관함에서", "Music from your library"),
    THROWBACK("Throwback jams", "추억의 음악"),
    FORGOTTEN("Forgotten favorites", "잊고 있던 좋은 음악", "잊고 있던 최애곡"),
    TRENDING_FOR_YOU("Trending songs for you", "나만을 위한 인기 급상승 곡", "Trending for you", "Trending tracks for you"),
    QUICK_PICKS("Quick picks", "빠른 선곡"),
    SHORTS("Shorts", "쇼츠", "Featured Shorts", "Shorts highlights"),
    COVERS("Covers & remixes", "커버 및 리믹스", "Covers and remixes"),
    COMMUNITY("From the community", "커뮤니티 제공", "Community picks", "커뮤니티에서", "Trending community playlists", "인기 커뮤니티 재생목록"),
    KPOP("K-Pop", "K-Pop", "K‑Pop", "K-pop 음악"),
    FEATURED_PLAYLISTS("Featured playlists for you", "나를 위한 추천 재생목록", "Recommended playlists for you"),
    MIXES("Mixed for you", "맞춤 믹스", "나만의 믹스", "Mixes for you"),
    DISCOVERY("Today's discoveries", "오늘의 발견", "Today's discovery", "Discoveries for today"),
    MY_PLAYLIST("My playlists", "내 플레이리스트"),
    PODCAST_CONTINUE("Continue listening", "이어 듣기"),
    PODCAST_SUBSCRIBED("Your podcasts", "구독한 팟캐스트"),
    PODCAST_POPULAR("Recommended podcasts", "추천 팟캐스트");

    val id get() = name
    private val titles = (listOf(english, korean) + aliases).map(::normalizedTitle).toSet()

    companion object {
        private val byTitle by lazy {
            entries.filterNot { it in ADDED }.flatMap { section -> section.titles.map { it to section } }.toMap()
        }

        fun idFor(shelf: HomeShelf): String {
            val title = normalizedTitle(shelf.title)
            return (byTitle[title] ?: SHORTS.takeIf { title.startsWith("shorts ") })?.id ?: "feed:$title"
        }

        fun of(id: String): HomeSection? = entries.firstOrNull { it.id == id }

        /** Sections this app adds rather than the feed: matched by id, never by a feed title. */
        val ADDED by lazy { setOf(MY_PLAYLIST, PODCAST_CONTINUE, PODCAST_SUBSCRIBED, PODCAST_POPULAR) }

        /** The podcast sections, in their default order at the end of the feed. */
        val PODCASTS by lazy { listOf(PODCAST_CONTINUE, PODCAST_SUBSCRIBED, PODCAST_POPULAR) }
    }
}

/** Hoisted: `normalizedTitle` runs for every feed shelf and every section title, so it must not rebuild the pattern. */
private val WHITESPACE_RUN = Regex("\\s+")

/** A YouTube playlist id as it appears after `list=`; hoisted for the same reason. */
private val PLAYLIST_ID = Regex("[A-Za-z0-9_-]{2,120}")

private fun normalizedTitle(title: String) = title.trim().lowercase().replace('’', '\'').replace(WHITESPACE_RUN, " ")

/** A playlist the listener pinned to the home screen. */
@Serializable
data class HomePlaylist(val id: String, val title: String, val image: String?, val subtitle: String) {
    fun asCard() = ShelfItem(title, subtitle, image, videoId = null, browseId = id)

    companion object {
        fun fromSpotify(playlist: SpotifyPlaylist) =
            HomePlaylist(SPOTIFY_PAGE_PREFIX + playlist.id, playlist.name, playlist.imageUrl, "Spotify")

        fun fromCard(card: ShelfItem): HomePlaylist? = card.browseId?.takeIf {
            it.startsWith("VL") && it.length > 2 && !it.startsWith("VLOLAK")
        }?.let { HomePlaylist(it, card.title, card.thumbnailUrl, card.subtitle) }

        /** `VL…` for a YouTube (Music) playlist link, null for anything else. */
        fun youtubeBrowseId(link: String): String? {
            val input = link.trim()
            if (!input.startsWith("https://", true) && !input.startsWith("http://", true)) return null
            val uri = runCatching { URI(input) }.getOrNull() ?: return null
            val host = uri.host?.lowercase() ?: return null
            if (host !in setOf("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com")) return null
            val list = uri.rawQuery.orEmpty().split('&').mapNotNull {
                val (k, v) = it.split('=', limit = 2).takeIf { p -> p.size == 2 } ?: return@mapNotNull null
                v.takeIf { k == "list" }
            }.firstOrNull()?.takeIf {
                it.matches(PLAYLIST_ID) && !it.startsWith("RD") && !it.startsWith("OLAK")
            } ?: return null
            return "VL$list"
        }

        /** The playlist a YouTube Music or Spotify link points at; null when it isn't one. */
        suspend fun fromLink(link: String): HomePlaylist? {
            SpotifyImporter.extractPlaylistId(link)?.let { id ->
                // Any public playlist: named from Spotify's embed page; the library's own
                // copy (with its cover) when it is one of the listener's.
                val mine = runCatching { SpotifyLibrary.playlists().firstOrNull { it.id == id } }.getOrNull()
                if (mine != null) return fromSpotify(mine)
                val name = SpotifyImporter.fetchPlaylistTracks(id).first.ifBlank { error("Playlist unavailable") }
                return HomePlaylist(SPOTIFY_PAGE_PREFIX + id, name, null, "Spotify")
            }
            val browseId = youtubeBrowseId(link) ?: return null
            val header = YtMusicRepository.browseSongs(browseId).getOrThrow().header ?: error("Playlist unavailable")
            return HomePlaylist(browseId, header.title, header.thumbnailUrl, header.subtitle)
        }
    }
}

@Serializable
data class HomeLayout(
    val order: List<String> = emptyList(),
    val hidden: Set<String> = emptySet(),
    val playlists: List<HomePlaylist> = emptyList(),
) {
    val untouched: Boolean get() = order.isEmpty() && hidden.isEmpty() && playlists.isEmpty()

    fun isVisible(id: String): Boolean = id !in hidden && (id != HomeSection.MY_PLAYLIST.id || playlists.isNotEmpty())

    /**
     * The feed in the listener's order, hidden sections out, pinned playlists in. Recents stays first.
     * [added] are this app's own sections (podcasts) by id: at the end unless placed.
     */
    fun applyTo(feed: List<HomeShelf>, myPlaylistTitle: String, added: Map<String, HomeShelf> = emptyMap()): List<HomeShelf> {
        val extra = added.filter { (id, shelf) -> id !in hidden && shelf.items.isNotEmpty() }
        if (untouched) return feed + extra.values
        val playlistId = HomeSection.MY_PLAYLIST.id
        val regular = feed.map { HomeSection.idFor(it) to it } + extra.toList()
        val recents = regular.filter { it.first == HomeSection.RECENTS.id }.map { it.second }
        val custom = playlists.takeIf { isVisible(playlistId) }?.let {
            playlistId to HomeShelf(myPlaylistTitle, it.map(HomePlaylist::asCard))
        }
        val positions = order.withIndex().associate { it.value to it.index }
        return recents + (regular + listOfNotNull(custom))
            .filterNot { it.first == HomeSection.RECENTS.id || it.first in hidden }
            .sortedBy { positions[it.first] ?: if (it.first == playlistId) -1 else Int.MAX_VALUE }
            .map { it.second }
    }

    /** Every section the editor lists: the listener's order, then whatever the feed has that is new. */
    fun editorOrder(feed: List<HomeShelf>): List<String> {
        val playlistId = HomeSection.MY_PLAYLIST.id
        val initial = if (playlistId in order) order else listOf(playlistId) + order
        return (initial + feed.map(HomeSection::idFor) + HomeSection.PODCASTS.map { it.id } + hidden)
            .distinct().filterNot { it == HomeSection.RECENTS.id }
    }
}

/** KO: where the home layout is kept (the app hands in its own preferences) and the feed last shown. */
object HomeLayoutPreferences {
    private val json = Json { ignoreUnknownKeys = true }
    private var read: (() -> String?)? = null
    private var write: ((String) -> Unit)? = null
    private val value = MutableStateFlow(HomeLayout())
    val layout: StateFlow<HomeLayout> = value.asStateFlow()

    /** Section titles as the feed last named them, for the editor's rows. */
    private val _lastFeed = MutableStateFlow<List<HomeShelf>>(emptyList())
    val lastFeed: StateFlow<List<HomeShelf>> = _lastFeed.asStateFlow()

    /** The pinned playlists' heading, resolved in composition so it follows the app's language. */
    var myPlaylistTitle: @Composable () -> String = { HomeSection.MY_PLAYLIST.english }

    /** This app's own sections' headings (podcasts), resolved the same way. */
    var sectionTitle: @Composable (HomeSection) -> String = { it.english }

    fun install(read: () -> String?, write: (String) -> Unit) {
        this.read = read
        this.write = write
        reload()
    }

    /** Reads the stored layout again — after a settings backup or a sync replaced the file. */
    fun reload() {
        value.value = read?.invoke()?.let { runCatching { json.decodeFromString<HomeLayout>(it) }.getOrNull() } ?: HomeLayout()
    }

    fun setOrder(order: List<String>) = update(value.value.copy(order = order))

    fun setVisible(id: String, visible: Boolean) =
        update(value.value.copy(hidden = if (visible) value.value.hidden - id else value.value.hidden + id))

    fun setPlaylists(playlists: List<HomePlaylist>) = update(value.value.copy(playlists = playlists.distinctBy { it.id }))

    fun resetSections() = update(value.value.copy(order = emptyList(), hidden = emptySet()))

    internal fun sawFeed(feed: List<HomeShelf>) {
        if (feed.isNotEmpty() && _lastFeed.value !== feed) _lastFeed.value = feed
    }

    private fun update(next: HomeLayout) {
        write?.invoke(json.encodeToString(HomeLayout.serializer(), next))
        value.value = next
    }
}

/** The feed as the listener arranged it; also notes it for the editor. */
@Composable
internal fun arrangedHomeFeed(feed: List<HomeShelf>): List<HomeShelf> {
    val layout by HomeLayoutPreferences.layout.collectAsStateWithLifecycle()
    val title = HomeLayoutPreferences.myPlaylistTitle()
    val podcasts by HomePodcasts.shelves.collectAsStateWithLifecycle()
    val titles = HomeSection.PODCASTS.associateWith { HomeLayoutPreferences.sectionTitle(it) }
    val wanted = HomeSection.PODCASTS.filter { it.id !in layout.hidden }.toSet()
    val signedIn = com.music.bitchord.data.innertube.Innertube.cookie != null
    // Asked again when a section is switched on, on sign-in or out, and when the feed reloads.
    LaunchedEffect(wanted, signedIn, feed.firstOrNull()?.title) { HomePodcasts.refresh(wanted, signedIn) }
    val added = remember(podcasts, titles) {
        podcasts.mapNotNull { (section, items) -> titles[section]?.let { section.id to HomeShelf(it, items) } }.toMap()
    }
    val arranged = remember(feed, layout, title, added) { layout.applyTo(feed, title, added) }
    // Noting the feed for the editor writes a StateFlow, which is not something `remember`'s
    // calculation may do: it can be run and thrown away. A side effect runs once the
    // composition has actually been applied.
    SideEffect { HomeLayoutPreferences.sawFeed(feed) }
    return arranged
}

/** KO: the podcast sections' cards, asked of YouTube Music only for the sections shown. */
object HomePodcasts {
    private val _shelves = MutableStateFlow<Map<HomeSection, List<ShelfItem>>>(emptyMap())
    val shelves: StateFlow<Map<HomeSection, List<ShelfItem>>> = _shelves.asStateFlow()

    // Refreshes are launched from composition, so two can be in flight at once (a feed reload
    // landing while a section toggle is still loading). The mutex makes each one's check of
    // the cache, its fetch and its bookkeeping a single step, and the fields are volatile so a
    // read from any thread sees the last write.
    private val refreshLock = Mutex()
    @Volatile private var loadedAt = 0L
    @Volatile private var loadedFor: Pair<Set<HomeSection>, Boolean>? = null
    @Volatile private var shownSignedIn: Boolean? = null

    suspend fun refresh(wanted: Set<HomeSection>, signedIn: Boolean) {
        refreshLock.withLock { load(wanted, signedIn) }
    }

    private suspend fun load(wanted: Set<HomeSection>, signedIn: Boolean) {
        val key = wanted to signedIn
        // A feed reload within a few minutes doesn't ask again.
        if (key == loadedFor && System.currentTimeMillis() - loadedAt < 5 * 60_000) return
        if (wanted.isEmpty()) {
            _shelves.value = emptyMap()
            loadedFor = key
            return
        }
        val next = HashMap<HomeSection, List<ShelfItem>>()
        var failed = false
        if (HomeSection.PODCAST_CONTINUE in wanted || HomeSection.PODCAST_POPULAR in wanted) {
            YtMusicRepository.podcastsPage().onFailure { failed = true }.getOrNull()?.let { page ->
                val (continuing, recommended) = podcastCards(page)
                if (signedIn) next[HomeSection.PODCAST_CONTINUE] = continuing
                next[HomeSection.PODCAST_POPULAR] = recommended
            }
        }
        if (signedIn && HomeSection.PODCAST_SUBSCRIBED in wanted) {
            YtMusicRepository.libraryPodcasts().onFailure { failed = true }.getOrNull()?.let { shows ->
                // The library's automatic lists (new episodes, saved for later) are not shows.
                next[HomeSection.PODCAST_SUBSCRIBED] = shows.filter { it.browseId?.startsWith("MPSP") == true }
            }
        }
        // A part that failed keeps what it showed before (for the same sign-in only, never another
        // account's), and isn't remembered as loaded, so the next feed load asks again.
        val kept = if (failed && shownSignedIn == signedIn) _shelves.value else emptyMap()
        _shelves.value = (kept + next).filterKeys { it in wanted }
        shownSignedIn = signedIn
        if (!failed) {
            loadedAt = System.currentTimeMillis()
            loadedFor = key
        } else {
            loadedFor = null
        }
    }
}

/**
 * Episodes part-way heard, wherever the podcasts page lists them, and the shows
 * it recommends: the first shelf of shows (YouTube's own pick for this account).
 */
internal fun podcastCards(page: List<PodcastShelf>): Pair<List<ShelfItem>, List<ShelfItem>> {
    val continuing = page.flatMap { it.items }.filter { (it.progress ?: 0) in 1..97 }
        .map { it.item }.distinctBy { it.videoId }
    val recommended = page.firstOrNull { shelf -> shelf.items.any { it.item.browseId?.startsWith("MPSP") == true } }
        ?.items?.map { it.item }?.filter { it.browseId?.startsWith("MPSP") == true }.orEmpty()
    return continuing to recommended
}

/** KO: Home's shelf, for this app's own pages in the app module (the charts). */
@Composable
fun KoShelf(
    shelf: HomeShelf,
    onItemClick: (ShelfItem) -> Unit,
    currentSong: com.music.bitchord.data.model.Song? = null,
    isPlaying: Boolean = false,
) = Shelf(shelf = shelf, onItemClick = onItemClick, currentSong = currentSong, isPlaying = isPlaying)
