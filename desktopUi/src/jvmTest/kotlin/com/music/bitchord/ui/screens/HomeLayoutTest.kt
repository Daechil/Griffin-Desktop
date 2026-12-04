package com.music.bitchord.ui.screens

import com.music.bitchord.data.model.HomeShelf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class HomeLayoutTest {
    private val feed = listOf(
        HomeShelf("Quick picks", emptyList()),
        HomeShelf("최근 재생", emptyList()),
        HomeShelf("Mixed for you", emptyList()),
        HomeShelf("Something new", emptyList()),
    )

    private fun titles(shelves: List<HomeShelf>) = shelves.map { it.title }

    @Test
    fun `an untouched layout leaves the feed exactly as it was`() {
        assertEquals(feed, HomeLayout().applyTo(feed, "My playlists"))
    }

    @Test
    fun `hidden sections go, recents stays first, the listener's order holds`() {
        val layout = HomeLayout(
            order = listOf(HomeSection.MIXES.id, "feed:something new", HomeSection.QUICK_PICKS.id),
            hidden = setOf(HomeSection.QUICK_PICKS.id),
        )
        assertEquals(listOf("최근 재생", "Mixed for you", "Something new"), titles(layout.applyTo(feed, "My playlists")))
    }

    @Test
    fun `pinned playlists come in as one section, at the top until moved`() {
        val pinned = HomePlaylist("VLPL123", "Drive", null, "YouTube Music")
        val layout = HomeLayout(playlists = listOf(pinned))
        val arranged = layout.applyTo(feed, "내 플레이리스트")
        assertEquals("최근 재생", arranged[0].title)
        assertEquals("내 플레이리스트", arranged[1].title)
        assertEquals("VLPL123", arranged[1].items.single().browseId)
    }

    private val show = com.music.bitchord.data.model.ShelfItem("Show", "Host", null, null, "MPSPPL1")
    private val podcasts = mapOf(HomeSection.PODCAST_POPULAR.id to HomeShelf("추천 팟캐스트", listOf(show)))

    @Test
    fun `podcast sections join an untouched feed at the end`() {
        assertEquals(titles(feed) + "추천 팟캐스트", titles(HomeLayout().applyTo(feed, "My playlists", podcasts)))
        // Empty sections are not drawn.
        val empty = mapOf(HomeSection.PODCAST_CONTINUE.id to HomeShelf("이어 듣기", emptyList()))
        assertEquals(feed, HomeLayout().applyTo(feed, "My playlists", empty))
    }

    @Test
    fun `podcast sections can be hidden and moved, and are always in the editor`() {
        val hidden = HomeLayout(hidden = setOf(HomeSection.PODCAST_POPULAR.id))
        assertEquals(titles(hidden.applyTo(feed, "My playlists")), titles(hidden.applyTo(feed, "My playlists", podcasts)))
        val moved = HomeLayout(order = listOf(HomeSection.PODCAST_POPULAR.id, HomeSection.QUICK_PICKS.id))
        assertEquals(listOf("최근 재생", "추천 팟캐스트", "Quick picks"), titles(moved.applyTo(feed, "My playlists", podcasts)).take(3))
        val editor = HomeLayout().editorOrder(feed)
        HomeSection.PODCASTS.forEach { kotlin.test.assertTrue(it.id in editor) }
    }

    @Test
    fun `episodes part-way heard continue, shows are recommended`() {
        val episode = com.music.bitchord.data.model.ShelfItem("Ep", "Show", null, "vid1", null)
        val fresh = com.music.bitchord.data.model.ShelfItem("New", "Show", null, "vid2", null)
        val page = listOf(
            com.music.bitchord.data.innertube.PodcastShelf("Discover", listOf(com.music.bitchord.data.innertube.PodcastItem(show, null))),
            com.music.bitchord.data.innertube.PodcastShelf("Episodes", listOf(
                com.music.bitchord.data.innertube.PodcastItem(episode, 40),
                com.music.bitchord.data.innertube.PodcastItem(fresh, 0),
            )),
        )
        val (continuing, recommended) = podcastCards(page)
        assertEquals(listOf("vid1"), continuing.map { it.videoId })
        assertEquals(listOf("MPSPPL1"), recommended.map { it.browseId })
    }

    @Test
    fun `only real playlist links are taken`() {
        assertEquals("VLPLabc_123", HomePlaylist.youtubeBrowseId("https://music.youtube.com/playlist?list=PLabc_123"))
        assertNull(HomePlaylist.youtubeBrowseId("https://music.youtube.com/watch?v=x&list=RDAMVM1"))
        assertNull(HomePlaylist.youtubeBrowseId("https://example.com/playlist?list=PLabc"))
    }
}
