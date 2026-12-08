package com.music.bitchord.desktop

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DesktopUpdateCheckerTest {

    @Test
    fun higherCoreVersionIsNewer() {
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0", "1.10.1"))
        assertTrue(DesktopUpdateChecker.isNewer("1.10.2", "1.10.1"))
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-beta.1", "1.10.1"))
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0", "1.8-beta1"))
        assertFalse(DesktopUpdateChecker.isNewer("1.10.1", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("1.10.1", "2.0.0-beta.1"))
    }

    @Test
    fun stableBeatsPreReleaseOfSameCoreAndNeverDowngrades() {
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0", "2.0.0-beta.3"))
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0", "2.0.0-beta.5"))
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0", "2.0.0-rc.1"))
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0", "2.0.0-beta"))

        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.1", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.5", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-rc.9", "2.0.0"))
    }

    @Test
    fun numericPreReleaseIdentifiersCompareNumerically() {
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-beta.2", "2.0.0-beta.1"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.1", "2.0.0-beta.2"))

        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-beta.10", "2.0.0-beta.2"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.2", "2.0.0-beta.10"))

        assertTrue(DesktopUpdateChecker.isNewer("1.10.1-desktop.10", "1.10.1-desktop.2"))
        assertFalse(DesktopUpdateChecker.isNewer("1.10.1-desktop.2", "1.10.1-desktop.10"))
    }

    @Test
    fun arbitraryPreReleaseIdentifiersFollowSemVerPrecedence() {
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-beta", "2.0.0-alpha"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-alpha", "2.0.0-beta"))

        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-rc.1", "2.0.0-beta.9"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.9", "2.0.0-rc.1"))

        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-desktop.1", "2.0.0-beta.9"))
        assertTrue(DesktopUpdateChecker.isNewer("1.8-beta2", "1.8-beta1"))

        // Larger set of pre-release fields beats its prefix.
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-beta.1", "2.0.0-beta"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta", "2.0.0-beta.1"))

        // Non-numeric identifier has higher precedence than numeric identifier.
        assertTrue(DesktopUpdateChecker.isNewer("2.0.0-beta.alpha", "2.0.0-beta.1"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.1", "2.0.0-beta.alpha"))
    }

    @Test
    fun equalVersionsAreNotNewer() {
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta.2", "2.0.0-beta.2"))
        assertFalse(DesktopUpdateChecker.isNewer("1.10.1-desktop.12", "1.10.1-desktop.12"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0", "2.0"))
        assertFalse(DesktopUpdateChecker.isNewer("v2.0.0", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0+build.2", "2.0.0+build.1"))
        assertTrue(DesktopUpdateChecker.isNewer("v2.0.0-beta.2", "v2.0.0-beta.1"))
    }

    @Test
    fun malformedVersionsReturnFalse() {
        assertFalse(DesktopUpdateChecker.isNewer("", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0", ""))
        assertFalse(DesktopUpdateChecker.isNewer("   ", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("invalid", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0", "invalid"))
        assertFalse(DesktopUpdateChecker.isNewer("abc", "def"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.x", "2.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2..0", "1.0.0"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-", "2.0.0-beta.1"))
        assertFalse(DesktopUpdateChecker.isNewer("2.0.0-beta..1", "2.0.0-beta.1"))
        assertFalse(DesktopUpdateChecker.isNewer("-1.0.0", "0.0.1"))
    }
}
