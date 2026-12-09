package com.music.bitchord.desktop

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DesktopUpdateCheckerTest {

    private val windows = listOf("-windows-x64.msi", "-windows-x64-setup.exe")
    private val hash = "ab".repeat(32)

    private fun asset(name: String, state: String = "uploaded", digest: String = "sha256:$hash") =
        """{"name":"$name","state":"$state","size":123,"digest":"$digest",
           "browser_download_url":"https://github.com/Daechil/Griffin-Desktop/releases/download/x/$name"}"""

    private fun release(
        version: String,
        draft: Boolean = false,
        assets: List<String> = listOf(asset("Griffin-$version-windows-x64.msi")),
    ): JsonObject = Json.parseToJsonElement(
        """{"tag_name":"v$version","html_url":"https://github.com/r","draft":$draft,
           "assets":[${assets.joinToString(",")}]}""",
    ).jsonObject

    @Test
    fun newestOfSkipsDraftsAndPrefersTheHighestVersion() {
        val releases = listOf(
            release("2.0.0-beta.2"),
            release("2.0.0-beta.10"),
            release("3.0.0", draft = true),
            release("2.5.0", assets = emptyList()),
        )
        val newest = DesktopUpdateChecker.newestOf(releases, "1.0.0", windows)!!
        assertEquals("2.0.0-beta.10", newest.version)
        assertTrue(newest.isPreRelease)
        assertEquals(
            "2.0.0",
            DesktopUpdateChecker.newestOf(releases + release("2.0.0"), "1.0.0", windows)?.version,
        )
        assertNull(DesktopUpdateChecker.newestOf(releases, "2.0.0", windows))
    }

    @Test
    fun windowsPrefersMsiAndReadsDigestAndSize() {
        val setup = asset("Griffin-2.0.0-windows-x64-setup.exe")
        val msi = asset("Griffin-2.0.0-windows-x64.msi")
        val both = DesktopUpdateChecker.newestOf(
            listOf(release("2.0.0", assets = listOf(setup, msi))), "1.0.0", windows,
        )!!
        assertTrue(both.isMsi)
        assertEquals(hash, both.assetSha256)
        assertEquals(123L, both.assetSize)

        val unfinished = asset("Griffin-2.0.0-windows-x64.msi", state = "new")
        val badDigest = asset("Griffin-2.0.0-windows-x64-setup.exe", digest = "sha256:short")
        val fallback = DesktopUpdateChecker.newestOf(
            listOf(release("2.0.0", assets = listOf(unfinished, badDigest))), "1.0.0", windows,
        )!!
        assertFalse(fallback.isMsi)
        assertNull(fallback.assetSha256)
    }

    @Test
    fun onlyThisReposReleaseDownloadsAreAllowed() {
        listOf(
            "https://github.com/Daechil/Griffin-Desktop/releases/download/v1/a.msi",
            "https://github.com/daechil/griffin-desktop/releases/tag/v1",
            "https://objects.githubusercontent.com/x",
            "https://release-assets.githubusercontent.com/x",
        ).forEach { assertTrue(DesktopUpdateChecker.isAllowedDownloadUrl(it), it) }
        listOf(
            "http://github.com/Daechil/Griffin-Desktop/releases/download/v1/a.msi",
            "https://github.com/a/b",
            "https://github.com/Daechil/Griffin/releases/download/v1/a.msi",
            "https://github.com/Daechil/Griffin-Desktop/releases/../../../a/b",
            "https://github.com/Daechil/Griffin-Desktop/releases/%2e%2e/x",
            "https://raw.githubusercontent.com/a/b/main/a.msi",
            "https://evil-github.com/a",
            "https://github.com.attacker.com/a",
            "https://evilgithubusercontent.com/a",
            "https://github.com@attacker.com/a",
            "not a url",
        ).forEach { assertFalse(DesktopUpdateChecker.isAllowedDownloadUrl(it), it) }
    }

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
