package com.music.bitchord.desktop

import com.music.bitchord.data.sources.lossless.LosslessStore
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.prefs.Preferences
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class DesktopPersistenceAndSecretsTest {

    private val testNode: Preferences =
        Preferences.userRoot().node("com.music.bitchord.desktop.test.persist.${System.nanoTime()}")

    private val xorKey: Byte = 0x5A

    private fun fakeProtect(plain: ByteArray): ByteArray =
        ByteArray(plain.size) { i -> (plain[i].toInt() xor xorKey.toInt()).toByte() }

    private fun fakeUnprotect(sealed: ByteArray): ByteArray =
        ByteArray(sealed.size) { i -> (sealed[i].toInt() xor xorKey.toInt()).toByte() }

    @AfterTest
    fun tearDown() {
        runCatching { testNode.removeNode() }
    }

    @Test
    fun `default DesktopPersistence instances share one backing store and Json`() {
        val first = DesktopPersistence()
        val second = DesktopPersistence()
        assertSame(first.store, second.store)
        assertSame(DesktopPersistence.shared.store, first.store)
        assertSame(DesktopPersistence.sharedJson, DesktopPersistence.sharedJson)
    }

    @Test
    fun `shared store memory cache is immediately coherent and survives flushNow cold reload`() {
        val shared = DesktopPersistence.SharedStore(testNode)
        val writer = DesktopPersistence(shared)
        val reader = DesktopPersistence(shared)

        writer.saveString("cached_key", "value_1")
        writer.saveBoolean("flag_key", true)
        writer.saveInt("int_key", 42)
        writer.saveFloat("float_key", 1.25f)

        // Immediate memory visibility across instances sharing the store.
        assertEquals("value_1", reader.readString("cached_key"))
        assertTrue(reader.boolean("flag_key", false))
        assertEquals(42, reader.int("int_key", 0))
        assertEquals(1.25f, reader.float("float_key", 0f))

        // Unset boolean honors caller default rather than caching a previous default.
        assertTrue(reader.boolean("unset_flag", true))
        assertFalse(reader.boolean("unset_flag", false))

        // Flush synchronously and prove a cold instance reads the same values from Preferences.
        writer.flushNow()
        val cold = DesktopPersistence(testNode)
        assertEquals("value_1", cold.string("cached_key"))
        assertTrue(cold.boolean("flag_key", false))
        assertEquals(42, cold.int("int_key", 0))
        assertEquals(1.25f, cold.float("float_key", 0f))
    }

    @Test
    fun `windows secrets are stored with dpapi prefix and legacy plaintext migrates transparently`() {
        val store = DesktopPersistence(testNode)

        // 1. Legacy plaintext stored before DPAPI migration.
        store.saveString("legacy_token", "plain-secret-value")
        store.flushNow()

        // Reading on Windows returns plaintext AND transparently migrates stored value to dpapi:...
        val migrated = store.readSecret(
            key = "legacy_token",
            isWindows = true,
            protect = ::fakeProtect,
            unprotect = ::fakeUnprotect,
        )
        assertEquals("plain-secret-value", migrated)

        val rawAfterMigration = store.string("legacy_token")
        assertTrue(rawAfterMigration.startsWith(DesktopSecretStore.DPAPI_PREFIX), "expected dpapi prefix: $rawAfterMigration")
        assertFalse(rawAfterMigration.contains("plain-secret-value"))

        // Subsequent read decrypts the migrated dpapi value cleanly.
        assertEquals(
            "plain-secret-value",
            store.readSecret(
                key = "legacy_token",
                isWindows = true,
                protect = ::fakeProtect,
                unprotect = ::fakeUnprotect,
            ),
        )
    }

    @Test
    fun `dpapi protect failure preserves existing secret and never overwrites with blank`() {
        val store = DesktopPersistence(testNode)

        assertTrue(
            store.saveSecret(
                key = "discord_token",
                value = "original-secret",
                isWindows = true,
                protect = ::fakeProtect,
            ),
        )
        val rawBefore = store.string("discord_token")
        assertTrue(rawBefore.startsWith(DesktopSecretStore.DPAPI_PREFIX))

        // Attempt to overwrite while DPAPI protect fails -> must return false and preserve old secret.
        assertFalse(
            store.saveSecret(
                key = "discord_token",
                value = "new-secret",
                isWindows = true,
                protect = { null },
            ),
        )
        assertEquals(rawBefore, store.string("discord_token"))
        assertEquals(
            "original-secret",
            store.readSecret(
                key = "discord_token",
                isWindows = true,
                protect = ::fakeProtect,
                unprotect = ::fakeUnprotect,
            ),
        )

        // Legacy plaintext migration when DPAPI protect fails must still return value and preserve stored entry.
        store.saveString("legacy_cookie", "legacy-cookie-val")
        val readDuringFailure = store.readSecret(
            key = "legacy_cookie",
            isWindows = true,
            protect = { null },
            unprotect = ::fakeUnprotect,
        )
        assertEquals("legacy-cookie-val", readDuringFailure)
        assertEquals("legacy-cookie-val", store.string("legacy_cookie"))

        // Explicit clear (empty string) still works even if DPAPI is unavailable.
        assertTrue(
            store.saveSecret(
                key = "discord_token",
                value = "",
                isWindows = true,
                protect = { null },
            ),
        )
        assertNull(
            store.readSecret(
                key = "discord_token",
                isWindows = true,
                protect = ::fakeProtect,
                unprotect = ::fakeUnprotect,
            ),
        )
    }

    @Test
    fun `non-windows secret storage works without DPAPI`() {
        val store = DesktopPersistence(testNode)
        assertTrue(
            store.saveSecret(
                key = "spdc",
                value = "linux-cookie",
                isWindows = false,
                protect = { error("DPAPI must not be invoked on non-Windows") },
            ),
        )
        assertEquals("linux-cookie", store.string("spdc"))
        assertEquals(
            "linux-cookie",
            store.readSecret(
                key = "spdc",
                isWindows = false,
                protect = { error("DPAPI must not be invoked on non-Windows") },
                unprotect = { error("DPAPI must not be invoked on non-Windows") },
            ),
        )
    }

    @Test
    fun `DesktopLossless and DesktopLyricsSettings preserve stored credentials when DPAPI returns null`() {
        val store = DesktopPersistence(testNode)
        val prevRead = LosslessStore.read
        val prevWrite = LosslessStore.write
        val prevManifest = LosslessStore.manifestFile
        try {
            // 1. DesktopLossless: write valid session, then simulate DPAPI returning null.
            var failProtect = false
            DesktopLossless.install(
                store = store,
                isWindows = true,
                protect = { bytes -> if (failProtect) null else fakeProtect(bytes) },
                unprotect = ::fakeUnprotect,
            )
            LosslessStore.write("tidal", """{"token":"first-session"}""")
            assertEquals("""{"token":"first-session"}""", LosslessStore.read("tidal"))
            assertNull(DesktopLossless.lastPersistError.value)

            failProtect = true
            LosslessStore.write("tidal", """{"token":"second-session"}""")
            assertNotNull(DesktopLossless.lastPersistError.value)
            // Previous session MUST remain intact rather than being wiped with "".
            assertEquals("""{"token":"first-session"}""", LosslessStore.read("tidal"))

            // 2. DesktopLyricsSettings: write valid Claude key, then simulate DPAPI returning null.
            failProtect = false
            DesktopLyricsSettings.install(
                store = store,
                isWindows = true,
                protect = { bytes -> if (failProtect) null else fakeProtect(bytes) },
                unprotect = ::fakeUnprotect,
            )
            assertTrue(DesktopLyricsSettings.setClaudeApiKey("sk-ant-first-key"))
            assertEquals("sk-ant-first-key", DesktopLyricsSettings.claudeApiKey.value)
            assertNull(DesktopLyricsSettings.keyPersistError.value)

            val sealedBefore = store.string("ko_claude_api_key")
            assertEquals(
                "sk-ant-first-key",
                String(fakeUnprotect(Base64.getDecoder().decode(sealedBefore)), StandardCharsets.UTF_8),
            )

            failProtect = true
            assertFalse(DesktopLyricsSettings.setClaudeApiKey("sk-ant-second-key"))
            assertNotNull(DesktopLyricsSettings.keyPersistError.value)
            assertEquals("sk-ant-first-key", DesktopLyricsSettings.claudeApiKey.value)
            assertEquals(sealedBefore, store.string("ko_claude_api_key"))
        } finally {
            LosslessStore.read = prevRead
            LosslessStore.write = prevWrite
            LosslessStore.manifestFile = prevManifest
            DesktopLyricsSettings.install(DesktopPersistence.shared)
            DesktopClaudeUsage.install(null)
        }
    }
}
