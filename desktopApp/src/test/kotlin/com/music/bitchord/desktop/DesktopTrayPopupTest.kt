package com.music.bitchord.desktop

import java.awt.Point
import java.awt.Rectangle
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DesktopTrayPopupTest {

    @AfterTest
    fun tearDown() {
        DesktopTrayMenu.publish(title = null, playing = false)
        DesktopTrayMenu.bind(
            onPlayPause = {},
            onNext = {},
            onPrevious = {},
            onOpenPlayer = {},
            onOpenSettings = {},
            onQuit = {},
        )
    }

    @Test
    fun `computeTrayPopupPosition opens above bottom-right tray anchor within work area`() {
        val workArea = Rectangle(0, 0, 1920, 1032)
        val pos = computeTrayPopupPosition(
            anchorX = 1860,
            anchorY = 1055,
            popupWidth = 264,
            popupHeight = 244,
            workArea = workArea,
            margin = 8,
        )
        assertEquals(1920 - 264 - 8, pos.x)
        assertEquals(1032 - 244 - 8, pos.y)
    }

    @Test
    fun `computeTrayPopupPosition opens below top bar anchor within work area`() {
        val workArea = Rectangle(0, 32, 1440, 868)
        val pos = computeTrayPopupPosition(
            anchorX = 1200,
            anchorY = 16,
            popupWidth = 264,
            popupHeight = 244,
            workArea = workArea,
            margin = 8,
        )
        assertEquals(1200 - 132, pos.x)
        assertEquals(32 + 8, pos.y)
    }

    @Test
    fun `computeTrayPopupPosition clamps negative multi-monitor coordinates`() {
        val workArea = Rectangle(-1920, 0, 1920, 1040)
        val pos = computeTrayPopupPosition(
            anchorX = -1900,
            anchorY = 1010,
            popupWidth = 264,
            popupHeight = 244,
            workArea = workArea,
            margin = 8,
        )
        assertEquals(-1920 + 8, pos.x)
        assertEquals(1010 - 244 - 8, pos.y)
    }

    @Test
    fun `DesktopTrayMenu publish stores structured metadata and parses legacy titles`() {
        DesktopTrayMenu.publish(
            title = "Everything — Artist A",
            playing = true,
            songTitle = "Everything — Pt. 2",
            songArtist = "Artist A",
            artworkUrl = "https://example.com/cover.jpg",
        )
        val explicitSnap = DesktopTrayMenu.snapshot()
        assertEquals("Everything — Pt. 2", explicitSnap.songTitle)
        assertEquals("Artist A", explicitSnap.songArtist)
        assertEquals("https://example.com/cover.jpg", explicitSnap.artworkUrl)
        assertTrue(explicitSnap.isPlaying)

        DesktopTrayMenu.publish(title = "Fallback Song — Fallback Artist", playing = false)
        val legacySnap = DesktopTrayMenu.snapshot()
        assertEquals("Fallback Song", legacySnap.songTitle)
        assertEquals("Fallback Artist", legacySnap.songArtist)
        assertNull(legacySnap.artworkUrl)
        assertFalse(legacySnap.isPlaying)
    }

    @Test
    fun `DesktopTrayPopup lifecycle helpers are safe in headless tests`() {
        DesktopTrayPopup.toggleAt(Point(100, 100), fallbackLogo = null)
        DesktopTrayPopup.refreshIfVisible()
        DesktopTrayPopup.hide()
        DesktopTrayPopup.dispose()
    }
}
