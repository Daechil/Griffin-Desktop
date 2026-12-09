package com.music.bitchord.desktop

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

    /** The first secret stored under [attributes], as bytes. */
    fun lookup(attributes: Map<String, String>): ByteArray? = DesktopLinuxSecretStore.lookup(attributes)

    /** Stores [secret] under [attributes], replacing whatever was there. */
    fun store(label: String, attributes: Map<String, String>, secret: ByteArray): Boolean =
        DesktopLinuxSecretStore.store(label, attributes, secret)

    /** Forgets everything stored under [attributes]. */
    fun remove(attributes: Map<String, String>): Boolean = DesktopLinuxSecretStore.remove(attributes)

    /** Whether a platform secret protection backend is reachable, for the settings screen to say so. */
    fun isAvailable(): Boolean = when {
        DesktopPlatform.isLinux -> DesktopLinuxSecretStore.isAvailable()
        DesktopPlatform.isWindows -> DesktopWindowsCrypto.protect(byteArrayOf(1)) != null
        else -> false
    }
}
