package com.music.bitchord.data.innertube

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ArtistTopSongsTest {
    private val songRow = """
        {"musicResponsiveListItemRenderer":{
            "playlistItemData":{"videoId":"first-song"},
            "flexColumns":[
                {"musicResponsiveListItemFlexColumnRenderer":{"text":{"runs":[{"text":"First Song"}]}}}
            ]
        }}
    """

    private fun landingPage(sections: String) = Json.parseToJsonElement(
        """
        {"contents":{"singleColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"content":{
            "sectionListRenderer":{"contents":[$sections]}
        }}}]}}}
        """,
    ).jsonObject

    @Test
    fun usesBottomEndpointFromFirstNonEmptySongShelf() {
        val artist = InnertubeParser.parseArtistPage(
            landingPage(
                """
                {"musicShelfRenderer":{
                    "contents":[],
                    "bottomEndpoint":{"browseEndpoint":{"browseId":"unrelated"}}
                }},
                {"musicShelfRenderer":{
                    "contents":[$songRow],
                    "title":{"runs":[{"navigationEndpoint":{"browseEndpoint":{"browseId":"old"}}}]},
                    "bottomEndpoint":{"browseEndpoint":{"browseId":"top-songs","params":"tracks-only"}}
                }}
                """,
            ),
        )

        assertEquals(listOf("first-song"), artist.songs.map { it.videoId })
        assertEquals("top-songs", artist.moreSongsBrowseId)
        assertEquals("tracks-only", artist.moreSongsParams)
    }

    @Test
    fun fallsBackToTitleEndpointWhenBottomEndpointAbsent() {
        val artist = InnertubeParser.parseArtistPage(
            landingPage(
                """
                {"musicShelfRenderer":{
                    "contents":[$songRow],
                    "title":{"runs":[
                        {"text":"Top songs","navigationEndpoint":{"browseEndpoint":{"browseId":"VLPL123","params":"p1"}}}
                    ]}
                }}
                """,
            ),
        )

        assertEquals("VLPL123", artist.moreSongsBrowseId)
        assertEquals("p1", artist.moreSongsParams)
    }

    @Test
    fun missingBottomAndTitleEndpointsLeaveMoreSongsNull() {
        val artist = InnertubeParser.parseArtistPage(
            landingPage(
                """
                {"musicShelfRenderer":{
                    "contents":[$songRow],
                    "title":{"runs":[{"text":"Top songs"}]}
                }}
                """,
            ),
        )

        assertNull(artist.moreSongsBrowseId)
        assertNull(artist.moreSongsParams)
    }
}
