package com.music.bitchord.desktop

import com.music.bitchord.data.runCatchingCancellable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.WebSocket
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Signs into YouTube Music using a real Chromium browser already installed on the user's machine
 * (Chrome, Edge, Brave, Vivaldi) instead of JavaFX's older WebView.
 *
 * Uses a dedicated Griffin sign-in profile directory so it never touches or collides with the
 * user's default browser profile, supports Passkeys / Windows Hello / modern Google sign-in,
 * keeps the session across re-authentications, and closes automatically once YouTube Music loads.
 */
internal object DesktopSystemBrowserSignIn {

    data class SystemBrowser(
        val id: String,
        val name: String,
        val executable: Path,
    )

    private const val YOUTUBE_SIGN_IN_URL =
        "https://accounts.google.com/AccountChooser?service=youtube" +
            "&continue=https%3A%2F%2Fmusic.youtube.com%2F"

    private const val YOUTUBE_MUSIC_PREFIX = "https://music.youtube.com"

    private const val SPOTIFY_SIGN_IN_URL =
        "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F"

    private const val SPOTIFY_OPEN_PREFIX = "https://open.spotify.com"

    private const val SPOTIFY_COOKIE_NAME = "sp_dc"

    private val json = Json { ignoreUnknownKeys = true }

    private val httpClient: HttpClient by lazy {
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .build()
    }

    private const val DETECT_CACHE_TTL_NS = 5L * 60L * 1_000_000_000L

    private data class CachedDetection(
        val browser: SystemBrowser?,
        val expiresAtNanos: Long,
    )

    private val detectScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val detectLock = Any()
    private val refreshing = AtomicBoolean(false)

    @Volatile
    private var cachedDetection: CachedDetection? = null

    internal var browserDetector: () -> SystemBrowser? = ::detectBrowser

    internal fun resetDetectionCache() {
        cachedDetection = null
        refreshing.set(false)
    }

    /** The preferred installed browser on this machine, or null if none is found. */
    val detected: SystemBrowser?
        get() {
            val now = System.nanoTime()
            val cached = cachedDetection
            if (cached != null) {
                if (now >= cached.expiresAtNanos && refreshing.compareAndSet(false, true)) {
                    detectScope.launch {
                        try {
                            val fresh = runCatchingCancellable { browserDetector() }.getOrNull()
                            cachedDetection = CachedDetection(fresh, System.nanoTime() + DETECT_CACHE_TTL_NS)
                        } finally {
                            refreshing.set(false)
                        }
                    }
                }
                return cached.browser
            }
            return synchronized(detectLock) {
                val again = cachedDetection
                if (again != null) return@synchronized again.browser
                val found = runCatching { browserDetector() }.getOrNull()
                cachedDetection = CachedDetection(found, System.nanoTime() + DETECT_CACHE_TTL_NS)
                found
            }
        }

    /** Whether a real installed browser can be launched for sign-in. */
    val available: Boolean
        get() = detected != null

    /**
     * Launches [browser] in app mode and suspends until the user signs into YouTube Music,
     * returning the resulting `Cookie` header. Throws [CancellationException] if the window is
     * closed before signing in.
     */
    suspend fun captureYouTube(browser: SystemBrowser? = detected): String = captureViaCdp(
        browser = browser,
        startUrl = YOUTUBE_SIGN_IN_URL,
        targetUrlPrefix = YOUTUBE_MUSIC_PREFIX,
        serviceLabel = "YouTube Music",
    ) { cookies ->
        buildCookieHeader(cookies)
            .takeIf { it.isNotBlank() && DesktopBrowserCookies.hasSigningSecret(it) }
    }

    /**
     * Launches [browser] in app mode and suspends until the user signs into Spotify, returning the
     * resulting `sp_dc` cookie value. Throws [CancellationException] if the window is closed early.
     */
    suspend fun captureSpotify(browser: SystemBrowser? = detected): String = captureViaCdp(
        browser = browser,
        startUrl = SPOTIFY_SIGN_IN_URL,
        targetUrlPrefix = SPOTIFY_OPEN_PREFIX,
        serviceLabel = "Spotify",
    ) { cookies ->
        buildSpotifyCookie(cookies)
    }

    private suspend fun captureViaCdp(
        browser: SystemBrowser?,
        startUrl: String,
        targetUrlPrefix: String,
        serviceLabel: String,
        extractSession: (JsonArray) -> String?,
    ): String = withContext(Dispatchers.IO) {
        val target = browser ?: error(
            DesktopStrings["d_no_browser_profile_was_found_on_this_machine", "No compatible browser was found on this machine."],
        )
        val profileDir = signInProfileDir(target.id)
        Files.createDirectories(profileDir)

        val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        DesktopTrackLog.log("sign-in: launching ${target.name} app window ($serviceLabel) on local CDP port $port")

        val process = ProcessBuilder(
            listOf(
                target.executable.toString(),
                "--user-data-dir=${profileDir.toAbsolutePath()}",
                "--remote-debugging-port=$port",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-default-apps",
                "--window-size=540,780",
                "--app=$startUrl",
            ),
        )
            // No --remote-allow-origins: the JDK WebSocket sends no Origin, so only web pages are refused.
            // Discarded rather than piped: an unread pipe would stall Chromium once it fills.
            .redirectOutput(ProcessBuilder.Redirect.DISCARD)
            .redirectError(ProcessBuilder.Redirect.DISCARD)
            .start()

        val startedAt = System.currentTimeMillis()
        var cdpSeen = false

        try {
            while (true) {
                delay(500)
                val targets = fetchTargets(port)
                if (targets != null) {
                    cdpSeen = true
                    val matchingTarget = targets.firstOrNull { entry ->
                        entry.type == "page" && entry.url.startsWith(targetUrlPrefix)
                    }
                    if (matchingTarget?.webSocketUrl != null) {
                        // Give the destination page a brief moment to finish setting session cookies.
                        delay(800)
                        val session = fetchCdpCookies(matchingTarget.webSocketUrl)?.let(extractSession)
                        if (session != null) {
                            DesktopTrackLog.log("sign-in: captured $serviceLabel session from ${target.name}")
                            return@withContext session
                        }
                    }
                } else {
                    val elapsed = System.currentTimeMillis() - startedAt
                    if (cdpSeen || (!process.isAlive && elapsed > 5_000L)) {
                        throw CancellationException("sign-in browser closed")
                    }
                    if (elapsed > 20_000L) {
                        error(
                            DesktopStrings.format(
                                "d_browser_signin_timeout",
                                target.name,
                                fallback = "Could not connect to %1\$s sign-in window.",
                            ),
                        )
                    }
                }
            }
            @Suppress("UNREACHABLE_CODE")
            error("unreachable")
        } finally {
            withContext(NonCancellable) {
                closeBrowserQuietly(port, process)
            }
        }
    }

    /**
     * Extracts the `sp_dc` cookie from a CDP `Network.getAllCookies` / `Storage.getCookies` array,
     * preferring `open.spotify.com` entries over broader `.spotify.com` entries.
     */
    internal fun buildSpotifyCookie(cookies: JsonArray): String? {
        var broad: String? = null
        var openSpecific: String? = null
        for (element in cookies) {
            val obj = element as? JsonObject ?: continue
            val domain = obj["domain"]?.jsonPrimitive?.contentOrNull?.lowercase().orEmpty()
            val name = obj["name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val value = obj["value"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            if (name != SPOTIFY_COOKIE_NAME || value.isEmpty()) continue
            when (domain) {
                "open.spotify.com", ".open.spotify.com" -> openSpecific = value
                "spotify.com", ".spotify.com" -> broad = value
            }
        }
        return (openSpecific ?: broad)?.takeIf { it.isNotBlank() }
    }

    /**
     * Builds a `Cookie` header string from a CDP `Network.getAllCookies` / `Storage.getCookies`
     * array, keeping only `youtube.com` cookies and letting `music.youtube.com` override broader
     * `.youtube.com` entries on name collisions.
     */
    internal fun buildCookieHeader(cookies: JsonArray): String {
        val broad = LinkedHashMap<String, String>()
        val musicSpecific = LinkedHashMap<String, String>()
        for (element in cookies) {
            val obj = element as? JsonObject ?: continue
            val domain = obj["domain"]?.jsonPrimitive?.contentOrNull?.lowercase().orEmpty()
            val name = obj["name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val value = obj["value"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            if (name.isEmpty() || value.isEmpty()) continue
            val isYouTube = domain == "youtube.com" || domain.endsWith(".youtube.com")
            if (!isYouTube) continue
            if (domain == "music.youtube.com" || domain == ".music.youtube.com") {
                musicSpecific[name] = value
            } else {
                broad[name] = value
            }
        }
        val merged = LinkedHashMap<String, String>(broad.size + musicSpecific.size)
        merged.putAll(broad)
        merged.putAll(musicSpecific)
        return merged.entries.joinToString("; ") { "${it.key}=${it.value}" }
    }

    private data class CdpTarget(
        val type: String,
        val url: String,
        val webSocketUrl: String?,
    )

    private fun fetchTargets(port: Int): List<CdpTarget>? = runCatching {
        val req = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/json/list"))
            .timeout(Duration.ofSeconds(2))
            .GET()
            .build()
        val resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() !in 200..299) return null
        val array = json.parseToJsonElement(resp.body()).jsonArray
        array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            CdpTarget(
                type = obj["type"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                url = obj["url"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                webSocketUrl = obj["webSocketDebuggerUrl"]?.jsonPrimitive?.contentOrNull,
            )
        }
    }.getOrNull()

    private fun fetchCdpCookies(wsUrl: String): JsonArray? {
        val networkResult = cdpCommand(wsUrl, """{"id":1,"method":"Network.getAllCookies"}""", 1)
        return networkResult
            ?.get("result")?.jsonObject
            ?.get("cookies")?.jsonArray
            ?: cdpCommand(wsUrl, """{"id":2,"method":"Storage.getCookies"}""", 2)
                ?.get("result")?.jsonObject
                ?.get("cookies")?.jsonArray
    }

    private suspend fun closeBrowserQuietly(port: Int, process: Process) = withContext(NonCancellable + Dispatchers.IO) {
        runCatching {
            val req = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/json/version"))
                .timeout(Duration.ofSeconds(1))
                .GET()
                .build()
            val resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() in 200..299) {
                val wsUrl = json.parseToJsonElement(resp.body())
                    .jsonObject["webSocketDebuggerUrl"]?.jsonPrimitive?.contentOrNull
                if (!wsUrl.isNullOrBlank()) {
                    cdpCommand(wsUrl, """{"id":99,"method":"Browser.close"}""", 99, timeoutSeconds = 2)
                }
            }
        }
        terminateProcessTree(process)
    }

    internal fun terminateProcessTree(
        process: Process,
        gracefulWaitMs: Long = 2_000L,
        destroyWaitMs: Long = 1_000L,
    ) {
        runCatching {
            if (!process.waitFor(gracefulWaitMs, TimeUnit.MILLISECONDS)) {
                val descendants = runCatching { process.descendants().toList() }.getOrDefault(emptyList())
                process.destroy()
                if (!process.waitFor(destroyWaitMs, TimeUnit.MILLISECONDS)) {
                    runCatching {
                        process.descendants().forEach { child ->
                            runCatching { child.destroyForcibly() }
                        }
                    }
                    descendants.forEach { child ->
                        runCatching { if (child.isAlive) child.destroyForcibly() }
                    }
                    process.destroyForcibly()
                } else {
                    descendants.forEach { child ->
                        runCatching { if (child.isAlive) child.destroyForcibly() }
                    }
                }
            }
        }
    }

    private fun cdpCommand(
        wsUrl: String,
        payload: String,
        expectedId: Int,
        timeoutSeconds: Long = 5,
    ): JsonObject? = runCatchingCancellable {
        val responseFuture = CompletableFuture<JsonObject?>()
        val buffer = StringBuilder()

        val wsFuture = httpClient.newWebSocketBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .buildAsync(
                URI(wsUrl),
                object : WebSocket.Listener {
                    override fun onText(webSocket: WebSocket, data: CharSequence, last: Boolean): CompletionStage<*> {
                        buffer.append(data)
                        if (last) {
                            val message = buffer.toString()
                            buffer.setLength(0)
                            runCatching {
                                val parsed = json.parseToJsonElement(message).jsonObject
                                if (parsed["id"]?.jsonPrimitive?.intOrNull == expectedId) {
                                    responseFuture.complete(parsed)
                                }
                            }
                        }
                        webSocket.request(1)
                        return CompletableFuture.completedFuture(null)
                    }

                    override fun onClose(
                        webSocket: WebSocket,
                        statusCode: Int,
                        reason: String?,
                    ): CompletionStage<*> {
                        responseFuture.complete(null)
                        return CompletableFuture.completedFuture(null)
                    }

                    override fun onError(webSocket: WebSocket, error: Throwable) {
                        responseFuture.complete(null)
                    }
                },
            )

        val ws = try {
            wsFuture.get(timeoutSeconds, TimeUnit.SECONDS)
        } catch (e: Throwable) {
            wsFuture.cancel(true)
            wsFuture.whenComplete { socket, _ -> runCatching { socket?.abort() } }
            throw e
        }

        var closedGracefully = false
        try {
            ws.sendText(payload, true).get(timeoutSeconds, TimeUnit.SECONDS)
            val result = responseFuture.get(timeoutSeconds, TimeUnit.SECONDS)
            if (result != null) {
                closedGracefully = runCatching {
                    ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(1, TimeUnit.SECONDS)
                    true
                }.getOrDefault(false)
            }
            result
        } finally {
            if (!closedGracefully) {
                runCatching { ws.abort() }
            }
        }
    }.getOrNull()

    private fun signInProfileDir(browserId: String): Path {
        val home = Paths.get(System.getProperty("user.home"))
        val base = when {
            DesktopPlatform.isWindows -> {
                val localAppData = System.getenv("LOCALAPPDATA")?.takeIf { it.isNotBlank() }?.let(Paths::get)
                    ?: home.resolve("AppData/Local")
                localAppData.resolve("Griffin/SignInBrowser")
            }
            DesktopPlatform.isMac -> home.resolve("Library/Application Support/Griffin/SignInBrowser")
            else -> {
                val xdg = System.getenv("XDG_DATA_HOME")?.takeIf { it.isNotBlank() }?.let(Paths::get)
                    ?: home.resolve(".local/share")
                xdg.resolve("griffin/signin-browser")
            }
        }
        return base.resolve(browserId)
    }

    private fun detectBrowser(): SystemBrowser? = when {
        DesktopPlatform.isWindows -> detectWindowsBrowser()
        DesktopPlatform.isMac -> detectMacBrowser()
        else -> detectLinuxBrowser()
    }

    private fun detectWindowsBrowser(): SystemBrowser? {
        val programFiles = System.getenv("ProgramFiles")?.takeIf { it.isNotBlank() }?.let(Paths::get)
        val programFilesX86 = System.getenv("ProgramFiles(x86)")?.takeIf { it.isNotBlank() }?.let(Paths::get)
        val localAppData = System.getenv("LOCALAPPDATA")?.takeIf { it.isNotBlank() }?.let(Paths::get)
            ?: Paths.get(System.getProperty("user.home"), "AppData", "Local")

        data class Candidate(
            val browser: SystemBrowser,
            val localState: Path,
            val priority: Int,
        )

        fun findExe(vararg paths: Path?): Path? = paths.filterNotNull().firstOrNull { Files.isRegularFile(it) }

        val candidates = listOfNotNull(
            findExe(
                programFiles?.resolve("Google/Chrome/Application/chrome.exe"),
                programFilesX86?.resolve("Google/Chrome/Application/chrome.exe"),
                localAppData.resolve("Google/Chrome/Application/chrome.exe"),
            )?.let {
                Candidate(
                    SystemBrowser("chrome", "Chrome", it),
                    localAppData.resolve("Google/Chrome/User Data/Local State"),
                    priority = 0,
                )
            },
            findExe(
                programFilesX86?.resolve("Microsoft/Edge/Application/msedge.exe"),
                programFiles?.resolve("Microsoft/Edge/Application/msedge.exe"),
                localAppData.resolve("Microsoft/Edge/Application/msedge.exe"),
            )?.let {
                Candidate(
                    SystemBrowser("edge", "Edge", it),
                    localAppData.resolve("Microsoft/Edge/User Data/Local State"),
                    priority = 1,
                )
            },
            findExe(
                programFiles?.resolve("BraveSoftware/Brave-Browser/Application/brave.exe"),
                programFilesX86?.resolve("BraveSoftware/Brave-Browser/Application/brave.exe"),
                localAppData.resolve("BraveSoftware/Brave-Browser/Application/brave.exe"),
            )?.let {
                Candidate(
                    SystemBrowser("brave", "Brave", it),
                    localAppData.resolve("BraveSoftware/Brave-Browser/User Data/Local State"),
                    priority = 2,
                )
            },
            findExe(
                localAppData.resolve("Vivaldi/Application/vivaldi.exe"),
                programFiles?.resolve("Vivaldi/Application/vivaldi.exe"),
            )?.let {
                Candidate(
                    SystemBrowser("vivaldi", "Vivaldi", it),
                    localAppData.resolve("Vivaldi/User Data/Local State"),
                    priority = 3,
                )
            },
        )
        if (candidates.isEmpty()) return null

        // Prefer whichever installed browser the user actually used most recently.
        return candidates.sortedWith(
            compareByDescending<Candidate> { candidate ->
                runCatching {
                    if (Files.isRegularFile(candidate.localState)) {
                        Files.getLastModifiedTime(candidate.localState).toMillis()
                    } else {
                        0L
                    }
                }.getOrDefault(0L)
            }.thenBy { it.priority },
        ).first().browser
    }

    private fun detectMacBrowser(): SystemBrowser? {
        val candidates = listOf(
            SystemBrowser("chrome", "Chrome", Paths.get("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")),
            SystemBrowser("edge", "Edge", Paths.get("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")),
            SystemBrowser("brave", "Brave", Paths.get("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser")),
            SystemBrowser("vivaldi", "Vivaldi", Paths.get("/Applications/Vivaldi.app/Contents/MacOS/Vivaldi")),
        )
        return candidates.firstOrNull { Files.isExecutable(it.executable) }
    }

    private fun detectLinuxBrowser(): SystemBrowser? {
        val dirs = System.getenv("PATH").orEmpty()
            .split(java.io.File.pathSeparator)
            .filter(String::isNotBlank)
            .map(Paths::get)
        val specs = listOf(
            Triple("chrome", "Chrome", listOf("google-chrome", "google-chrome-stable")),
            Triple("edge", "Edge", listOf("microsoft-edge", "microsoft-edge-stable")),
            Triple("brave", "Brave", listOf("brave-browser", "brave")),
            Triple("chromium", "Chromium", listOf("chromium", "chromium-browser")),
        )
        for ((id, name, binaries) in specs) {
            for (binary in binaries) {
                val found = dirs.map { it.resolve(binary) }.firstOrNull { Files.isExecutable(it) }
                if (found != null) return SystemBrowser(id, name, found)
            }
        }
        return null
    }
}
