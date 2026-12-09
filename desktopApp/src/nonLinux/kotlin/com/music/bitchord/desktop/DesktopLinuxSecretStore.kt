package com.music.bitchord.desktop

/** Non-Linux no-op secret-store stub (Windows uses DPAPI in [DesktopSecretStore]). */
internal object DesktopLinuxSecretStore {
    fun lookup(attributes: Map<String, String>): ByteArray? = null
    fun store(label: String, attributes: Map<String, String>, secret: ByteArray): Boolean = false
    fun remove(attributes: Map<String, String>): Boolean = false
    fun isAvailable(): Boolean = false
}
