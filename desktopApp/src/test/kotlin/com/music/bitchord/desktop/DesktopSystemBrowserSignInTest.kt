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
}
