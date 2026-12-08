package com.music.bitchord.desktop

import java.nio.file.Files
import java.sql.DriverManager
import java.util.UUID
import java.util.prefs.Preferences
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class Wave6BOptimizationTest {

    @Test
    fun `DesktopStrings caches catalogues and avoids duplicate en XML parsing`() {
        val before = DesktopStrings.language.value
        try {
            DesktopStrings.setLanguage("en")
            val englishCurrent = DesktopStrings.currentCatalogueForTest()
            assertSame(
                DesktopStrings.englishCatalogueForTest(),
                englishCurrent,
                "en language should share the exact same map with english fallback",
            )
            // Missing key lookup should not trigger a second parse of en catalogues.
            assertEquals("fallback-text", DesktopStrings["wave6b_nonexistent_key", "fallback-text"])
            assertEquals(1, DesktopStrings.parseCountForTest("en"), "en.xml must be parsed at most once")
            assertEquals(1, DesktopStrings.parseCountForTest("desktop-en"), "desktop-en.xml must be parsed at most once")

            DesktopStrings.setLanguage("ko")
            val koCatalogue = DesktopStrings.currentCatalogueForTest()
            val koParseCount = DesktopStrings.parseCountForTest("ko")
            val desktopKoParseCount = DesktopStrings.parseCountForTest("desktop-ko")
            assertEquals(1, koParseCount)
            assertEquals(1, desktopKoParseCount)

            // Repeated language switches must hit the ConcurrentHashMap cache without reparsing.
            DesktopStrings.setLanguage("ja")
            DesktopStrings.setLanguage("en")
            assertSame(DesktopStrings.englishCatalogueForTest(), DesktopStrings.currentCatalogueForTest())
            DesktopStrings.setLanguage("ko")
            assertSame(koCatalogue, DesktopStrings.currentCatalogueForTest())
            assertEquals(koParseCount, DesktopStrings.parseCountForTest("ko"))
            assertEquals(desktopKoParseCount, DesktopStrings.parseCountForTest("desktop-ko"))
            assertEquals(1, DesktopStrings.parseCountForTest("en"))
            assertEquals(1, DesktopStrings.parseCountForTest("desktop-en"))

            // Single-lookup format() still formats positional arguments cleanly.
            assertEquals(
                "Used 42 MB",
                DesktopStrings.format("wave6b_nonexistent_fmt", 42, fallback = "Used %1\$d MB"),
            )
        } finally {
            DesktopStrings.setLanguage(before)
        }
    }

    @Test
    fun `DesktopClaudeUsage reports non-empty for web search only and rolls over via refreshMonth`() {
        var month = "2026-11"
        val nodeName = "wave6b_claude_${UUID.randomUUID().toString().replace("-", "")}"
        val prefs = Preferences.userRoot().node("com.music.bitchord.desktop.test").node(nodeName)
        val store = DesktopPersistence(prefs)
        try {
            DesktopClaudeUsage.install(store) { month }
            DesktopClaudeUsage.resetCurrentMonth()
            assertTrue(DesktopClaudeUsage.usage.value.isEmpty)

            // Web search only: inputTokens/outputTokens stay 0, yet usage is NOT empty.
            DesktopClaudeUsage.recordSearch(3)
            val recorded = DesktopClaudeUsage.usage.value
            assertEquals(0L, recorded.inputTokens)
            assertEquals(0L, recorded.outputTokens)
            assertFalse(recorded.isEmpty, "web-search-only usage must not be reported as empty")
            assertTrue(abs(0.03 - recorded.estimatedUsd()) < 1e-9)

            // Flushing async persistence queue writes the serialized usage into store.
            DesktopClaudeUsage.flush()
            val persisted = store.string("ko_claude_usage")
            assertTrue(persisted.contains(DesktopClaudeUsage.WEB_SEARCH_MODEL), "persisted usage should include web_search")

            // Advance month and invoke refreshMonth() without recording new tokens.
            month = "2026-12"
            assertEquals("2026-11", DesktopClaudeUsage.usage.value.month)

            val refreshed = DesktopClaudeUsage.refreshMonth()
            assertEquals("2026-12", refreshed.month)
            assertEquals("2026-12", DesktopClaudeUsage.usage.value.month)
            assertTrue(refreshed.isEmpty)
            val previousUsd = assertNotNull(refreshed.previousMonthUsd)
            assertTrue(abs(0.03 - previousUsd) < 1e-9, "expected previous month cost 0.03, got $previousUsd")
        } finally {
            DesktopClaudeUsage.flush()
            DesktopClaudeUsage.install(null)
            runCatching { prefs.removeNode() }
        }
    }

    @Test
    fun `DesktopMediaCache isolates canvas, innertubex, and lyrics-cache from clear and trim`() {
        val root = Files.createTempDirectory("wave6b-media-cache-")
        try {
            DesktopMediaCache.overrideDirectoryForTest(root)

            assertEquals(root.resolve("canvas"), DesktopMediaCache.canvasDir)
            assertEquals(root.resolve("innertubex"), DesktopMediaCache.innerTubeXDir)
            assertEquals(root.resolve("lyrics-cache"), DesktopMediaCache.lyricsCacheDir)

            val clipA = DesktopMediaCache.pathFor("https://example.invalid/clip-a.mp4", "mp4")
            val clipB = DesktopMediaCache.pathFor("https://example.invalid/clip-b.mp4", "mp4")
            assertEquals(DesktopMediaCache.canvasDir, clipA.parent)
            Files.write(clipA, ByteArray(128) { 1 })
            Files.write(clipB, ByteArray(128) { 2 })

            val innertubeState = DesktopMediaCache.innerTubeXDir.resolve("player_state.json")
            val lyricsEntry = DesktopMediaCache.lyricsCacheDir.resolve("track-123.json")
            Files.writeString(innertubeState, """{"visitorData":"keep"}""")
            Files.writeString(lyricsEntry, """{"translated":"keep"}""")

            // trim() evicts canvas clips over the cap while preserving sibling subdirectories.
            DesktopMediaCache.trim(limit = 64L)
            assertTrue(DesktopMediaCache.sizeBytes() <= 64L)
            assertTrue(Files.exists(innertubeState), "trim() must not delete innertubex files")
            assertTrue(Files.exists(lyricsEntry), "trim() must not delete lyrics-cache files")

            // Write another clip, then clear() must only remove files in canvas/.
            Files.write(clipA, ByteArray(64) { 3 })
            val freed = DesktopMediaCache.clear()
            assertEquals(64L, freed)
            assertEquals(0L, DesktopMediaCache.sizeBytes())
            assertFalse(Files.exists(clipA))
            assertTrue(Files.exists(innertubeState), "clear() must not delete innertubex files")
            assertTrue(Files.exists(lyricsEntry), "clear() must not delete lyrics-cache files")
            assertEquals("""{"visitorData":"keep"}""", Files.readString(innertubeState))
            assertEquals("""{"translated":"keep"}""", Files.readString(lyricsEntry))
        } finally {
            DesktopMediaCache.overrideDirectoryForTest(null)
            root.toFile().deleteRecursively()
        }
    }

    @Test
    fun `Windows paths unify under LOCALAPPDATA Griffin and migrate legacy data safely`() {
        val sandbox = Files.createTempDirectory("wave6b-win-paths-")
        try {
            val home = sandbox.resolve("home")
            val localAppData = sandbox.resolve("LocalAppData")
            val env: (String) -> String? = { key ->
                when (key) {
                    "LOCALAPPDATA" -> localAppData.toString()
                    else -> null
                }
            }

            val legacyMedia = home.resolve(".cache").resolve("bitchord").resolve("media")
            Files.createDirectories(legacyMedia)
            Files.writeString(legacyMedia.resolve("legacy-clip.mp4"), "clip-data")

            val resolvedMedia = DesktopMediaCache.resolveBaseDirectory(
                isWindows = true,
                env = env,
                userHome = home,
            )
            assertEquals(localAppData.resolve("Griffin").resolve("media"), resolvedMedia)
            assertEquals("clip-data", Files.readString(resolvedMedia.resolve("legacy-clip.mp4")))

            val legacyLyrics = home.resolve(".local").resolve("share").resolve("bitchord").resolve("lyrics")
            Files.createDirectories(legacyLyrics)
            Files.writeString(legacyLyrics.resolve("paid-translation.json"), """{"ok":true}""")

            val resolvedLyrics = DesktopLyricsSettings.resolveKeepDir(
                isWindows = true,
                env = env,
                userHome = home,
            ).toPath()
            assertEquals(localAppData.resolve("Griffin").resolve("lyrics"), resolvedLyrics)
            assertEquals("""{"ok":true}""", Files.readString(resolvedLyrics.resolve("paid-translation.json")))
        } finally {
            sandbox.toFile().deleteRecursively()
        }
    }

    @Test
    fun `DesktopBrowserCookies filters exact youtube domains and prioritizes music youtube com`() {
        assertTrue(DesktopBrowserCookies.isYouTubeHost("youtube.com"))
        assertTrue(DesktopBrowserCookies.isYouTubeHost(".youtube.com"))
        assertTrue(DesktopBrowserCookies.isYouTubeHost("music.youtube.com"))
        assertTrue(DesktopBrowserCookies.isYouTubeHost(".music.youtube.com"))
        assertTrue(DesktopBrowserCookies.isYouTubeHost("WWW.YOUTUBE.COM"))

        assertFalse(DesktopBrowserCookies.isYouTubeHost("evil-youtube.com"))
        assertFalse(DesktopBrowserCookies.isYouTubeHost(".evil-youtube.com"))
        assertFalse(DesktopBrowserCookies.isYouTubeHost("notyoutube.com"))
        assertFalse(DesktopBrowserCookies.isYouTubeHost("youtube.com.attacker.test"))
        assertFalse(DesktopBrowserCookies.isYouTubeHost(""))

        // music.youtube.com listed before .youtube.com must still win on collision,
        // while evil-youtube.com cookies must be excluded completely.
        val merged = DesktopBrowserCookies.mergeYouTubeCookies(
            listOf(
                Triple("music.youtube.com", "SAPISID", "music-sapisid"),
                Triple(".youtube.com", "SAPISID", "broad-sapisid"),
                Triple("evil-youtube.com", "SAPISID", "evil-sapisid"),
                Triple("evil-youtube.com", "EVIL_TOKEN", "should-not-leak"),
                Triple(".youtube.com", "SID", "broad-sid"),
                Triple("youtube.com", "HSID", "root-hsid"),
            ),
        )
        assertEquals("music-sapisid", merged["SAPISID"])
        assertEquals("broad-sid", merged["SID"])
        assertEquals("root-hsid", merged["HSID"])
        assertFalse("EVIL_TOKEN" in merged, "evil-youtube.com cookie must be excluded")
    }

    @Test
    fun `DesktopBrowserCookies copies SQLite WAL sidecars and enforces domain filter on read`() {
        val dir = Files.createTempDirectory("wave6b-cookies-wal-")
        val db = dir.resolve("cookies.sqlite")
        try {
            DriverManager.getConnection("jdbc:sqlite:${db.toAbsolutePath()}").use { conn ->
                conn.createStatement().use { st ->
                    st.execute("PRAGMA journal_mode=WAL")
                    st.execute("PRAGMA wal_autocheckpoint=0")
                    st.execute("CREATE TABLE moz_cookies (host TEXT, name TEXT, value TEXT)")
                    st.execute("INSERT INTO moz_cookies VALUES ('music.youtube.com', 'SAPISID', 'music-secret')")
                    st.execute("INSERT INTO moz_cookies VALUES ('.youtube.com', 'SAPISID', 'broad-secret')")
                    st.execute("INSERT INTO moz_cookies VALUES ('.youtube.com', 'SID', 'broad-sid')")
                    st.execute("INSERT INTO moz_cookies VALUES ('evil-youtube.com', 'SAPISID', 'evil-secret')")
                    st.execute("INSERT INTO moz_cookies VALUES ('evil-youtube.com', 'LEAK', 'bad')")
                }
                // Keep connection open so WAL holds the recent rows while DesktopBrowserCookies copies it.
                val wal = db.resolveSibling("${db.fileName}-wal")
                assertTrue(Files.exists(wal), "WAL sidecar should exist while writer connection is open")

                val copied = DesktopBrowserCookies.copyDatabaseWithSidecars(db)
                val copiedWal = copied.resolveSibling("${copied.fileName}-wal")
                try {
                    assertTrue(Files.exists(copiedWal), "WAL sidecar must be copied alongside database")
                } finally {
                    DesktopBrowserCookies.deleteDatabaseWithSidecars(copied)
                    assertFalse(Files.exists(copied))
                    assertFalse(Files.exists(copiedWal))
                }

                val result = DesktopBrowserCookies.read(
                    DesktopBrowserCookies.Profile(
                        browser = "Firefox",
                        profile = "default",
                        family = DesktopBrowserCookies.Family.FIREFOX,
                        database = db,
                    ),
                )
                val session = assertIs<DesktopBrowserCookies.Result.Session>(result)
                assertTrue(session.cookie.contains("SAPISID=music-secret"), "music.youtube.com must win: ${session.cookie}")
                assertTrue(session.cookie.contains("SID=broad-sid"), "broad cookie missing: ${session.cookie}")
                assertFalse(session.cookie.contains("evil-secret"), "evil-youtube.com must be excluded: ${session.cookie}")
                assertFalse(session.cookie.contains("LEAK="), "evil-youtube.com cookie leaked: ${session.cookie}")
            }
        } finally {
            dir.toFile().deleteRecursively()
        }
    }
}
