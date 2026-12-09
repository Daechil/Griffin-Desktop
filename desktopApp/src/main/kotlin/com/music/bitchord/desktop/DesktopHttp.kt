package com.music.bitchord.desktop

import com.music.bitchord.data.Http
import io.ktor.client.HttpClient
import io.ktor.client.HttpClientConfig
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Shared Ktor HTTP client for desktop callers backed by `:shared`'s [Http.transportClient].
 *
 * Keeps one OkHttp connection pool, DNS, and dispatcher across `:shared`, Coil, update checks,
 * add-ons, Listen Together, scrobbling, and YouTube session fetches, and closes derived clients on exit.
 */
internal object DesktopHttp {
    private const val DEFAULT_CONNECT_TIMEOUT_MS = 15_000L
    private const val DEFAULT_REQUEST_TIMEOUT_MS = 20_000L

    private val shutdownRegistered = AtomicBoolean(false)
    private val derivedClients = CopyOnWriteArrayList<HttpClient>()

    @Volatile
    private var initialized = false

    val client: HttpClient by lazy {
        initialized = true
        registerShutdownHook()
        HttpClient(OkHttp) {
            engine {
                preconfigured = Http.transportClient
            }
            install(HttpTimeout) {
                connectTimeoutMillis = DEFAULT_CONNECT_TIMEOUT_MS
                requestTimeoutMillis = DEFAULT_REQUEST_TIMEOUT_MS
            }
        }
    }

    /**
     * Creates a lightweight client sharing [client]'s CIO engine with caller-specific plugins
     * (such as `ContentNegotiation` or `WebSockets`), tracked for JVM shutdown cleanup.
     */
    fun derived(block: HttpClientConfig<*>.() -> Unit): HttpClient =
        client.config(block).also { derivedClients.add(it) }

    private fun registerShutdownHook() {
        if (!shutdownRegistered.compareAndSet(false, true)) return
        try {
            Runtime.getRuntime().addShutdownHook(
                Thread(
                    { closeAll() },
                    "bitchord-http-shutdown",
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

    private fun closeAll() {
        for (derived in derivedClients) {
            runCatching { derived.close() }
        }
        derivedClients.clear()
        if (initialized) {
            runCatching { client.close() }
        }
    }
}
