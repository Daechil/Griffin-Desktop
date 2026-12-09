package com.music.bitchord.desktop

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class DesktopSystemBrowserSignInTest {

    @Test
    fun `buildCookieHeader keeps youtube cookies and prefers music subdomain overrides`() {
        val cookies = Json.parseToJsonElement(
            """
            [
              {"name": "SID", "value": "google_sid", "domain": ".google.com"},
              {"name": "SID", "value": "yt_sid", "domain": ".youtube.com"},
              {"name": "SAPISID", "value": "yt_sapisid", "domain": ".youtube.com"},
              {"name": "PREF", "value": "broad_pref", "domain": ".youtube.com"},
              {"name": "PREF", "value": "music_pref", "domain": "music.youtube.com"},
              {"name": "EMPTY", "value": "", "domain": ".youtube.com"}
            ]
            """.trimIndent(),
        ).jsonArray

        val header = DesktopSystemBrowserSignIn.buildCookieHeader(cookies)
        assertEquals("SID=yt_sid; SAPISID=yt_sapisid; PREF=music_pref", header)
        assertTrue(DesktopBrowserCookies.hasSigningSecret(header))
    }

    @Test
    fun `buildSpotifyCookie extracts sp_dc and prefers open_spotify subdomain`() {
        val cookies = Json.parseToJsonElement(
            """
            [
              {"name": "sp_dc", "value": "other_site", "domain": ".example.com"},
              {"name": "sp_t", "value": "ignored_token", "domain": ".spotify.com"},
              {"name": "sp_dc", "value": "broad_sp_dc", "domain": ".spotify.com"},
              {"name": "sp_dc", "value": "open_sp_dc", "domain": "open.spotify.com"},
              {"name": "sp_dc", "value": "", "domain": "spotify.com"}
            ]
            """.trimIndent(),
        ).jsonArray

        assertEquals("open_sp_dc", DesktopSystemBrowserSignIn.buildSpotifyCookie(cookies))
    }

    @Test
    fun `windows job object struct layout fits Win32 x64 ABI when running on Windows`() {
        if (!DesktopPlatform.isWindows) return
        val cls = Class.forName("com.music.bitchord.desktop.DesktopWindowsJobObject\$JobObjectExtendedLimitInformation")
        val info = cls.getDeclaredConstructor().newInstance() as com.sun.jna.Structure
        val arch = System.getProperty("os.arch").lowercase()
        if ("64" in arch) {
            assertEquals(144, info.size())
        }
    }
}
