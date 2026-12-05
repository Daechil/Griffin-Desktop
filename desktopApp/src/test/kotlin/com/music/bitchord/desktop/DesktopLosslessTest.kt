package com.music.bitchord.desktop

import com.music.bitchord.data.model.Song
import com.music.bitchord.data.sources.lossless.LosslessProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** KO: Tidal and Qobuz on the desktop, on the phone's own broker and catalogue code. */
class DesktopLosslessTest {

    @Test
    fun `each kind is its own provider and back`() {
        assertEquals(LosslessProvider.Tidal, DesktopLossless.provider(DesktopSourceKind.TIDAL))
        assertEquals(LosslessProvider.Qobuz, DesktopLossless.provider(DesktopSourceKind.QOBUZ))
        assertEquals(DesktopSourceKind.QOBUZ, DesktopLossless.kindOf(LosslessProvider.Qobuz))
        assertEquals(DesktopSourceKind.TIDAL, DesktopLossless.kindOf(LosslessProvider.Tidal))
        assertTrue(DesktopLossless.isLossless(DesktopSourceKind.TIDAL))
        assertFalse(DesktopLossless.isLossless(DesktopSourceKind.JIOSAAVN))
    }

    @Test
    fun `a catalogue row belongs to the provider it came from only`() {
        val tidalRow = Song(videoId = "lossless:${LosslessProvider.Tidal.id}:123", title = "t", artist = "a", thumbnailUrl = null)
        assertTrue(DesktopLossless.owns(DesktopSourceKind.TIDAL, tidalRow))
        assertFalse(DesktopLossless.owns(DesktopSourceKind.QOBUZ, tidalRow))
        assertFalse(DesktopLossless.owns(DesktopSourceKind.TIDAL, Song(videoId = "dQw4w9WgXcQ", title = "t", artist = "a", thumbnailUrl = null)))
    }

    @Test
    fun `the packaged runtime carries the module the check's page is served from`() {
        val script = java.io.File("build.gradle.kts").readText()
        assertTrue("\"jdk.httpserver\"" in script, "jdk.httpserver missing: verification would fail in the installed app")
    }

    @Test
    fun `the packaged runtime carries what JavaFX web needs`() {
        val script = java.io.File("build.gradle.kts").readText()
        // javafx.web requires both: scripts return JSObjects, and every loaded page is an HTMLDocument.
        for (module in listOf("jdk.jsobject", "jdk.xml.dom")) {
            assertTrue("\"$module\"" in script, "$module missing: the installed app's web views would fail")
        }
    }
}
