package com.music.bitchord.desktop

import com.music.bitchord.desktop.secrets.SecretServiceApi
import org.freedesktop.dbus.DBusPath
import org.freedesktop.dbus.connections.impl.DBusConnection
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.types.Variant
import java.nio.charset.StandardCharsets
import java.util.Base64

/** The platform's own password store, for the credentials this app holds. */
internal object DesktopSecretStore {

    /** Prefix marking values sealed with the current Windows user's DPAPI key. */
    internal const val DPAPI_PREFIX = "dpapi:"

    /** Result of unsealing a preference-stored secret value. */
    internal data class UnsealResult(
        val value: String?,
        val needsMigration: Boolean,
    )

    /** Plain-text transport. */
    private const val PLAIN = "plain"

    private const val DEFAULT_COLLECTION = "/org/freedesktop/secrets/aliases/default"

    /**
     * Seals [plain] for preference storage. On Windows, wraps DPAPI ciphertext with [DPAPI_PREFIX]
     * and returns `null` if DPAPI fails (callers must NOT overwrite existing credentials on `null`).
     * On non-Windows platforms, returns [plain] unchanged.
     */
    internal fun sealForWindows(
        plain: String,
        isWindows: Boolean = DesktopPlatform.isWindows,
        protect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::protect,
    ): String? {
        if (!isWindows || plain.isEmpty()) return plain
        val sealed = protect(plain.toByteArray(StandardCharsets.UTF_8)) ?: return null
        return DPAPI_PREFIX + Base64.getEncoder().encodeToString(sealed)
    }

    /**
     * Unseals a stored preference value. Recognizes [DPAPI_PREFIX]-protected values and flags
     * legacy plaintext values on Windows with [UnsealResult.needsMigration] = true.
     */
    internal fun unsealFromWindows(
        stored: String?,
        isWindows: Boolean = DesktopPlatform.isWindows,
        unprotect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::unprotect,
    ): UnsealResult {
        if (stored.isNullOrEmpty()) return UnsealResult(null, needsMigration = false)
        if (stored.startsWith(DPAPI_PREFIX)) {
            if (!isWindows) return UnsealResult(null, needsMigration = false)
            val decoded = runCatching { Base64.getDecoder().decode(stored.removePrefix(DPAPI_PREFIX)) }
                .getOrNull()
                ?.let(unprotect)
                ?.toString(StandardCharsets.UTF_8)
            return UnsealResult(decoded, needsMigration = false)
        }
        return UnsealResult(value = stored, needsMigration = isWindows)
    }

    /**
     * Runs [block] with an open Secret Service session, or returns null.
     *
     * Secret Service is a Linux session-bus API. Elsewhere there is no bus to reach, and the failed
     * connect takes about ten seconds on macOS, which every account switch and sign-out paid.
     */
    private fun <T> withService(
        block: (DBusConnection, SecretServiceApi.Service, DBusPath) -> T?,
    ): T? = if (!DesktopPlatform.isLinux) null else runCatching {
        DBusConnectionBuilder.forSessionBus().withShared(false).build().use { connection ->
            val service = connection.getRemoteObject(
                SecretServiceApi.BUS_NAME,
                SecretServiceApi.SERVICE_PATH,
                SecretServiceApi.Service::class.java,
            )
            val session = service.OpenSession(PLAIN, Variant("")).session
            block(connection, service, session)
        }
    }.getOrElse {
        DesktopTrackLog.log("secret store unavailable: ${it.message}")
        null
    }

    /** The first secret stored under [attributes], as bytes. */
    fun lookup(attributes: Map<String, String>): ByteArray? = withService { _, service, session ->
        val found = service.SearchItems(attributes)
        val items = buildList {
            addAll(found.unlocked)
            if (found.locked.isNotEmpty()) {
                runCatching { service.Unlock(found.locked) }.getOrNull()?.let { addAll(it.unlocked) }
            }
        }
        if (items.isEmpty()) return@withService null
        service.GetSecrets(items, session).values.firstOrNull()?.value
    }

    /** Stores [secret] under [attributes], replacing whatever was there. */
    fun store(label: String, attributes: Map<String, String>, secret: ByteArray): Boolean =
        withService { connection, service, session ->
            val collection = runCatching { service.ReadAlias("default")?.path }
                .getOrNull()
                ?.takeIf { it.isNotBlank() && it != "/" }
                ?: DEFAULT_COLLECTION
            val properties = mapOf<String, Variant<*>>(
                "org.freedesktop.Secret.Item.Label" to Variant(label),
                "org.freedesktop.Secret.Item.Attributes" to Variant(attributes, "a{ss}"),
            )
            val item = connection.getRemoteObject(
                SecretServiceApi.BUS_NAME,
                collection,
                SecretServiceApi.Collection::class.java,
            )
            item.CreateItem(
                properties,
                SecretServiceApi.Secret(session, ByteArray(0), secret, "text/plain; charset=utf8"),
                true,
            )
            true
        } ?: false

    /** Forgets everything stored under [attributes]. */
    fun remove(attributes: Map<String, String>): Boolean = withService { connection, service, _ ->
        val found = service.SearchItems(attributes)
        (found.unlocked + found.locked).forEach { path ->
            runCatching {
                connection.getRemoteObject(
                    SecretServiceApi.BUS_NAME,
                    path.path,
                    SecretServiceApi.Item::class.java,
                ).Delete()
            }
        }
        true
    } ?: false

    /** Whether a platform secret protection backend is reachable, for the settings screen to say so. */
    fun isAvailable(): Boolean = when {
        DesktopPlatform.isLinux -> withService { _, _, _ -> true } == true
        DesktopPlatform.isWindows -> DesktopWindowsCrypto.protect(byteArrayOf(1)) != null
        else -> false
    }
}
