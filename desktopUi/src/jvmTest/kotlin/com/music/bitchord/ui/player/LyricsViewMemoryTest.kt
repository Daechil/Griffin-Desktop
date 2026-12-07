package com.music.bitchord.ui.player

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LyricsViewMemoryTest {

    @Test
    fun `auto translation shows cached lyrics until reader explicitly turns it off`() {
        // Unset session choice follows the auto-translation setting.
        assertTrue(LyricsViewMemory.shouldAutoShowTranslation(userChoice = null, autoTranslationEnabled = true))
        assertFalse(LyricsViewMemory.shouldAutoShowTranslation(userChoice = null, autoTranslationEnabled = false))

        // Explicit reader toggle always wins over the setting.
        assertTrue(LyricsViewMemory.shouldAutoShowTranslation(userChoice = true, autoTranslationEnabled = false))
        assertTrue(LyricsViewMemory.shouldAutoShowTranslation(userChoice = true, autoTranslationEnabled = true))
        assertFalse(LyricsViewMemory.shouldAutoShowTranslation(userChoice = false, autoTranslationEnabled = true))
        assertFalse(LyricsViewMemory.shouldAutoShowTranslation(userChoice = false, autoTranslationEnabled = false))
    }

    @Test
    fun `autoShowAccepts skips google fallback while claude would answer`() {
        assertTrue(LyricsViewMemory.autoShowAccepts(byClaude = true, claudeFellBack = false, aheadPending = false))
        assertTrue(LyricsViewMemory.autoShowAccepts(byClaude = false, claudeFellBack = false, aheadPending = false))
        assertTrue(LyricsViewMemory.autoShowAccepts(byClaude = false, claudeFellBack = true, aheadPending = true))
        assertFalse(LyricsViewMemory.autoShowAccepts(byClaude = false, claudeFellBack = true, aheadPending = false))
    }
}
