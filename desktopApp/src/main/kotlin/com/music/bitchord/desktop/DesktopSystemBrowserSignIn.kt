package com.music.bitchord.desktop

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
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

    private val json = Json { ignoreUnknownKeys = true }

    private val httpClient: HttpClient by lazy {
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .build()
    }

    /** The preferred installed browser on this machine, or null if none is found. */
    val detected: SystemBrowser?
        get() = detectBrowser()

    /** Whether a real installed browser can be launched for sign-in. */
    val available: Boolean
        get() = detected != null

    /**
     * Launches [browser] in app mode and suspends until the user signs into YouTube Music,
     * returning the resulting `Cookie` header. Throws [CancellationException] if the window is
     * closed before signing in.
     */
    suspend fun captureYouTube(browser: SystemBrowser? = detected): String = withContext(Dispatchers.IO) {
        val target = browser ?: error(
            DesktopStrings["d_no_browser_profile_was_found_on_this_machine", "No compatible browser was found on this machine."],
        )
        val profileDir = signInProfileDir(target.id)
        Files.createDirectories(profileDir)

        val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        DesktopTrackLog.log("sign-in: launching ${target.name} app window on local CDP port $port")

        val process = ProcessBuilder(
            listOf(
                target.executable.toString(),
                "--user-data-dir=${profileDir.toAbsolutePath()}",
                "--remote-debugging-port=$port",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-default-apps",
                "--window-size=540,780",
                "--app=$YOUTUBE_SIGN_IN_URL",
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
                    val musicTarget = targets.firstOrNull { entry ->
                        entry.type == "page" && entry.url.startsWith(YOUTUBE_MUSIC_PREFIX)
                    }
                    if (musicTarget?.webSocketUrl != null) {
                        // Give music.youtube.com a brief moment to finish setting session cookies.
                        delay(800)
                        val cookie = fetchYouTubeCookies(musicTarget.webSocketUrl)
                        if (cookie != null && DesktopBrowserCookies.hasSigningSecret(cookie)) {
                            DesktopTrackLog.log("sign-in: captured YouTube Music session from ${target.name}")
                            return@withContext cookie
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
            closeBrowserQuietly(port, process)
        }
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

    private fun fetchYouTubeCookies(wsUrl: String): String? {
        val networkResult = cdpCommand(wsUrl, """{"id":1,"method":"Network.getAllCookies"}""", 1)
        val cookies = networkResult
            ?.get("result")?.jsonObject
            ?.get("cookies")?.jsonArray
            ?: cdpCommand(wsUrl, """{"id":2,"method":"Storage.getCookies"}""", 2)
                ?.get("result")?.jsonObject
                ?.get("cookies")?.jsonArray
            ?: return null
        return buildCookieHeader(cookies).takeIf { it.isNotBlank() }
    }

    private fun closeBrowserQuietly(port: Int, process: Process) {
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
        runCatching {
            if (!process.waitFor(2, TimeUnit.SECONDS)) {
                process.destroy()
            }
        }
    }

    private fun cdpCommand(
        wsUrl: String,
        payload: String,
        expectedId: Int,
        timeoutSeconds: Long = 5,
    ): JsonObject? = runCatching {
        val responseFuture = CompletableFuture<JsonObject?>()
        val buffer = StringBuilder()

        val ws = httpClient.newWebSocketBuilder()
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

                    override fun onError(webSocket: WebSocket, error: Throwable) {
                        responseFuture.complete(null)
                    }
                },
            )
            .get(timeoutSeconds, TimeUnit.SECONDS)

        try {
            ws.sendText(payload, true).get(timeoutSeconds, TimeUnit.SECONDS)
            responseFuture.get(timeoutSeconds, TimeUnit.SECONDS)
        } finally {
            runCatching { ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(1, TimeUnit.SECONDS) }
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
