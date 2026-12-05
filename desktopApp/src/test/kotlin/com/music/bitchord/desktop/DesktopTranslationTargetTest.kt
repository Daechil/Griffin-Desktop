package com.music.bitchord.desktop

import kotlin.test.Test
import kotlin.test.assertEquals

class DesktopTranslationTargetTest {

    @Test
    fun `the app language reaches the player in the endpoints' form`() {
        assertEquals("ko", translationTargetFor("ko"))
        assertEquals("ko", translationTargetFor("ko-KR"))
        assertEquals("en", translationTargetFor("en-US"))
        assertEquals("ja", translationTargetFor("ja"))
        assertEquals("zh-TW", translationTargetFor("zh-Hant"))
        assertEquals("zh-CN", translationTargetFor("zh-Hans"))
        assertEquals("en", translationTargetFor(""))
    }
}
