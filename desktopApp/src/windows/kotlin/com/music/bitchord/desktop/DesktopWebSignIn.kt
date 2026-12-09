package com.music.bitchord.desktop

import java.io.File
import java.net.CookieHandler
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.URI
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * Windows sign-in via the listener's already-installed Chromium browser (`Edge`, `Chrome`,
 * `Brave`, or `Vivaldi`), removing JavaFX WebKit from Windows builds.
 *
 * Uses [DesktopSystemBrowserSignIn] directly for both YouTube Music and Spotify, while keeping the
 * shared temp-directory cleanup queue used at JVM shutdown.
 */
internal object DesktopWebSignIn {

    /**
     * Windows shares the single system-browser CDP flow instead of rendering a second redundant
     * embedded WebView button in the YouTube sign-in dialog.
     */
    const val isSeparateInAppWindow: Boolean = false

    val available: Boolean get() = DesktopSystemBrowserSignIn.available

    suspend fun captureYouTube(): String = DesktopSystemBrowserSignIn.captureYouTube()

    suspend fun captureSpotify(): String = DesktopSystemBrowserSignIn.captureSpotify()

    private val pendingTempDirs = ConcurrentLinkedQueue<File>()

    init {
        try {
            Runtime.getRuntime().addShutdownHook(
                Thread(
                    { drainPendingTempDirs() },
                    "bitchord-signin-cleanup",
                ),
            )
        } catch (_: IllegalStateException) {
            // JVM is already shutting down.
        } catch (_: SecurityException) {
            // Restricted runtime without shutdown hook permission.
        } catch (_: LinkageError) {
            // Guard against unexpected class-loading / runtime linkage issues.
        }
    }

    internal fun enqueuePendingTempDir(folder: File) {
        pendingTempDirs.add(folder)
    }

    internal fun pendingTempDirCount(): Int = pendingTempDirs.size

    internal fun drainPendingTempDirs() {
        while (true) {
            val folder = pendingTempDirs.poll() ?: break
            runCatching { folder.deleteRecursively() }
        }
    }
}

/**
 * Cookie jar shim preserved on Windows without pulling JavaFX WebKit (`com.sun.webkit`).
 *
 * Because Windows runs sign-in and BotGuard inside an isolated Chromium/Edge process instead of an
 * in-process WebEngine, [install] is a no-op and never replaces the JVM's default cookie handler.
 */
internal object DesktopWebCookies : CookieHandler() {
    @Volatile
    private var jar: CookieHandler = CookieManager(null, CookiePolicy.ACCEPT_ALL)

    fun install() = Unit

    fun reset() {
        jar = CookieManager(null, CookiePolicy.ACCEPT_ALL)
    }

    override fun get(uri: URI, requestHeaders: Map<String, List<String>>): Map<String, List<String>> =
        jar.get(uri, requestHeaders)

    override fun put(uri: URI, responseHeaders: Map<String, List<String>>) =
        jar.put(uri, responseHeaders)
}
