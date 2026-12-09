package com.music.bitchord.desktop

import com.music.bitchord.data.Http
import com.music.bitchord.data.TrackLog
import com.music.bitchord.data.innertube.potoken.BadWebViewException
import com.music.bitchord.data.innertube.potoken.PO_TOKEN_HTML
import com.music.bitchord.data.innertube.potoken.PoTokenException
import com.music.bitchord.data.innertube.potoken.PoTokenMinter
import com.music.bitchord.data.innertube.potoken.buildExceptionForJsError
import com.music.bitchord.data.innertube.potoken.parseChallengeData
import com.music.bitchord.data.innertube.potoken.parseIntegrityTokenData
import com.music.bitchord.data.innertube.potoken.stringToU8
import com.music.bitchord.data.innertube.potoken.u8ToBase64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.Headers.Companion.toHeaders
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.WebSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.Base64
import java.util.Collections
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.Continuation
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * BotGuard PoToken minter for Windows backed by an installed headless Chromium (`Edge`, `Chrome`,
 * `Brave`, `Vivaldi`) over local CDP, eliminating the 43.7 MB JavaFX WebKit bundle and its 90 MB
 * native DLL from Windows builds.
 *
 * Loads [PO_TOKEN_HTML] under a synthetic `https://www.youtube.com/` document fulfilled locally
 * via CDP `Fetch.fulfillRequest` (matching Android's `loadDataWithBaseURL` origin and secure
 * context without hitting the network), runs `runBotGuard` -> `createPoTokenMinter`, and mints
 * per-track PoTokens over a persistent loopback WebSocket until expired or closed.
 */
class DesktopPoTokenWebView private constructor(
    private val continuation: Continuation<DesktopPoTokenWebView>,
    private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val scriptExecutor: ((String) -> Unit)? = null,
) : PoTokenMinter {

    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val initResumed = AtomicBoolean(false)

    @Volatile
    private var closed = false

    @Volatile
    override var isDead: Boolean = false
        private set

    private val poTokenContinuations =
        Collections.synchronizedMap(HashMap<String, Continuation<String>>())
    private val requestCounter = AtomicLong()

    @Volatile
    private var expirationInstant: Instant? = null

    @Volatile
    private var process: Process? = null

    @Volatile
    private var profileDir: Path? = null

    @Volatile
    private var cdp: CdpSession? = null

    internal fun onConsoleMessage(level: String, msg: String) {
        when (level) {
            "error" -> TrackLog.e(TAG, "JS: $msg")
            "warn" -> TrackLog.w(TAG, "JS: $msg")
            else -> TrackLog.d(TAG, "JS: $msg")
        }
    }

    /** An exception the page did not catch — mirrors Android & JavaFX behavior. */
    internal fun onUncaught(message: String) {
        if (initResumed.get()) {
            TrackLog.e(TAG, "Uncaught JavaScript error after initialization")
            isDead = true
            close(PoTokenException(message))
        } else {
            TrackLog.e(TAG, "PO-token JavaScript initialization failed: $message")
            close(buildExceptionForJsError(message))
        }
    }

    internal fun onMinterCreated() {
        TrackLog.d(TAG, "poToken minter created successfully, initialization complete")
        if (initResumed.compareAndSet(false, true)) {
            runCatching { continuation.resume(this) }
        }
    }

    override suspend fun generatePoToken(identifier: String): String {
        if (isDead || closed) {
            throw PoTokenException("PoToken WebView is dead/closed — instance must be recreated")
        }
        val requestKey = "#${requestCounter.incrementAndGet()}"
        return try {
            withTimeout(GENERATE_TIMEOUT_MS) {
                generatePoTokenInternal(identifier, requestKey)
            }
        } catch (_: TimeoutCancellationException) {
            isDead = true
            popPoTokenContinuation(requestKey)
            TrackLog.e(TAG, "PO-token generation timed out after ${GENERATE_TIMEOUT_MS}ms")
            throw PoTokenException("poToken generation timed out after ${GENERATE_TIMEOUT_MS}ms")
        }
    }

    private suspend fun generatePoTokenInternal(identifier: String, requestKey: String): String =
        withContext(dispatcher) {
            val testExecutor = scriptExecutor
            if (testExecutor != null) {
                suspendCancellableCoroutine { cont ->
                    val registered = synchronized(poTokenContinuations) {
                        if (isDead || closed) {
                            false
                        } else {
                            poTokenContinuations[requestKey] = cont
                            true
                        }
                    }
                    if (!registered) {
                        cont.resumeWithException(PoTokenException("PoToken WebView is dead/closed — instance must be recreated"))
                        return@suspendCancellableCoroutine
                    }
                    cont.invokeOnCancellation {
                        popPoTokenContinuation(requestKey)
                    }
                    TrackLog.d(TAG, "PO-token generation requested")
                    val script = """(function() {
                            var requestKey = "$requestKey"
                            try {
                                var u8Identifier = ${stringToU8(identifier)}
                                obtainPoToken(u8Identifier).then(function(poTokenU8) {
                                    $JS_INTERFACE.onObtainPoTokenResult(requestKey, poTokenU8.join(","))
                                }).catch(function(error) {
                                    $JS_INTERFACE.onObtainPoTokenError(requestKey, error + "\n" + (error.stack || ''))
                                })
                            } catch (error) {
                                $JS_INTERFACE.onObtainPoTokenError(requestKey, error + "\n" + error.stack)
                            }
                        })()"""
                    try {
                        testExecutor.invoke(script)
                    } catch (e: Exception) {
                        popPoTokenContinuation(requestKey)?.resumeWithException(
                            PoTokenException("Failed to execute PoToken script: ${e.message}"),
                        )
                    }
                }
            } else {
                val activeCdp = cdp
                    ?: throw PoTokenException("PoToken WebView is dead/closed — instance must be recreated")
                TrackLog.d(TAG, "PO-token generation requested")
                val expression = """(function() {
                        var u8Identifier = ${stringToU8(identifier)};
                        return obtainPoToken(u8Identifier).then(function(poTokenU8) {
                            return Array.prototype.join.call(poTokenU8, ",");
                        });
                    })()"""
                val poTokenU8 = try {
                    activeCdp.evaluateStringAsync(expression)
                } catch (c: CancellationException) {
                    throw c
                } catch (t: Throwable) {
                    isDead = true
                    throw (t as? PoTokenException)
                        ?: PoTokenException(t.message ?: "PoToken evaluation failed")
                }
                try {
                    u8ToBase64(poTokenU8)
                } catch (t: Throwable) {
                    throw (t as? PoTokenException)
                        ?: PoTokenException("Failed to decode PO token: ${t.message}")
                }
            }
        }

    internal fun onObtainPoTokenError(requestKey: String, error: String) {
        TrackLog.e(TAG, "PO-token JavaScript callback failed")
        popPoTokenContinuation(requestKey)?.resumeWithException(PoTokenException(error))
    }

    internal fun onObtainPoTokenResult(requestKey: String, poTokenU8: String) {
        TrackLog.d(TAG, "Encoded PO-token result received")
        val poToken = try {
            u8ToBase64(poTokenU8)
        } catch (t: Throwable) {
            popPoTokenContinuation(requestKey)?.resumeWithException(t)
            return
        }
        TrackLog.d(TAG, "PO token decoded")
        popPoTokenContinuation(requestKey)?.resume(poToken)
    }

    override val isExpired: Boolean
        get() = expirationInstant?.let { Instant.now().isAfter(it) } ?: true

    internal fun setExpirationForTest(instant: Instant?) {
        expirationInstant = instant
    }

    internal fun pendingContinuationCountForTest(): Int = synchronized(poTokenContinuations) {
        poTokenContinuations.size
    }

    private fun popPoTokenContinuation(identifier: String): Continuation<String>? =
        poTokenContinuations.remove(identifier)

    private fun popAllPoTokenContinuations(): Map<String, Continuation<String>> =
        synchronized(poTokenContinuations) {
            val result = poTokenContinuations.toMap()
            poTokenContinuations.clear()
            result
        }

    private suspend fun initializeLive() {
        val browser = DesktopSystemBrowserSignIn.detected
            ?: throw BadWebViewException("No compatible Chromium browser found for PoToken generation")
        val tempDir = Files.createTempDirectory("griffin-potoken-").also { profileDir = it }
        val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }

        TrackLog.d(TAG, "Starting headless ${browser.name} for BotGuard PoToken on port $port")
        val startedProcess = ProcessBuilder(
            listOf(
                browser.executable.toString(),
                "--headless=new",
                "--remote-debugging-port=$port",
                "--user-data-dir=${tempDir.toAbsolutePath()}",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-gpu",
                "--disable-extensions",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-component-update",
                "--disable-features=Translate,OptimizationHints,MediaRouter",
                "--mute-audio",
                "--disable-blink-features=AutomationControlled",
                "about:blank",
            ),
        )
            .redirectOutput(ProcessBuilder.Redirect.DISCARD)
            .redirectError(ProcessBuilder.Redirect.DISCARD)
            .start()

        process = startedProcess
        activeInstances.add(this)
        DesktopWindowsJobObject.assign(startedProcess)

        val target = awaitPageTarget(port, startedProcess)
        val pageLoaded = CompletableDeferred<Unit>()
        val fulfilledYouTubePage = AtomicBoolean(false)
        lateinit var session: CdpSession
        session = CdpSession.connect(
            wsUrl = target.webSocketUrl,
            scope = scope,
            onEvent = { method, params ->
                when (method) {
                    "Fetch.requestPaused" -> {
                        val requestId = params["requestId"]?.jsonPrimitive?.contentOrNull
                        val reqUrl = params["request"]?.jsonObject?.get("url")?.jsonPrimitive?.contentOrNull.orEmpty()
                        if (requestId != null) {
                            scope.launch {
                                if (reqUrl == YOUTUBE_HOME_URL || reqUrl == "https://www.youtube.com") {
                                    fulfilledYouTubePage.set(true)
                                    val encoded = Base64.getEncoder()
                                        .encodeToString(PO_TOKEN_HTML.toByteArray(StandardCharsets.UTF_8))
                                    runCatching {
                                        session.send(
                                            "Fetch.fulfillRequest",
                                            buildJsonObject {
                                                put("requestId", requestId)
                                                put("responseCode", 200)
                                                putJsonArray("responseHeaders") {
                                                    addJsonObject {
                                                        put("name", "Content-Type")
                                                        put("value", "text/html; charset=utf-8")
                                                    }
                                                }
                                                put("body", encoded)
                                            },
                                        )
                                    }
                                } else {
                                    runCatching {
                                        session.send(
                                            "Fetch.continueRequest",
                                            buildJsonObject { put("requestId", requestId) },
                                        )
                                    }
                                }
                            }
                        }
                    }
                    "Page.loadEventFired" -> {
                        if (fulfilledYouTubePage.get()) {
                            pageLoaded.complete(Unit)
                        }
                    }
                    "Runtime.consoleAPICalled" -> {
                        val type = params["type"]?.jsonPrimitive?.contentOrNull ?: "log"
                        val text = params["args"]?.jsonArray
                            ?.joinToString(" ") { it.jsonObject["value"]?.jsonPrimitive?.contentOrNull.orEmpty() }
                            .orEmpty()
                        if (text.isNotBlank()) onConsoleMessage(type, text)
                    }
                    "Runtime.exceptionThrown" -> {
                        val details = params["exceptionDetails"]?.jsonObject
                        val desc = details?.get("exception")?.jsonObject?.get("description")?.jsonPrimitive?.contentOrNull
                            ?: details?.get("text")?.jsonPrimitive?.contentOrNull
                            ?: "Uncaught JS exception"
                        onUncaught(desc)
                    }
                }
            },
            onClosed = { reason ->
                if (!closed) {
                    isDead = true
                    pageLoaded.completeExceptionally(PoTokenException(reason))
                }
            },
        )
        cdp = session

        session.send("Page.enable")
        session.send("Runtime.enable")
        session.send("Network.enable")
        session.send(
            "Network.setUserAgentOverride",
            buildJsonObject { put("userAgent", USER_AGENT) },
        )
        session.send(
            "Fetch.enable",
            buildJsonObject {
                putJsonArray("patterns") {
                    addJsonObject {
                        put("urlPattern", YOUTUBE_HOME_URL)
                        put("requestStage", "Request")
                    }
                }
            },
        )
        session.send(
            "Page.navigate",
            buildJsonObject { put("url", YOUTUBE_HOME_URL) },
        )
        pageLoaded.await()
        runCatching { session.send("Fetch.disable") }

        val createBody = makeBotguardServiceRequest(
            "https://www.youtube.com/api/jnn/v1/Create",
            buildJsonArray { add(REQUEST_KEY) }.toString(),
        )
        val parsedChallengeData = parseChallengeData(createBody)
        val botguardResponse = try {
            session.evaluateStringAsync(
                """(function() {
                    var data = $parsedChallengeData;
                    return runBotGuard(data).then(function(result) {
                        window.webPoSignalOutput = result.webPoSignalOutput;
                        return String(result.botguardResponse);
                    });
                })()""",
            )
        } catch (t: Throwable) {
            throw buildExceptionForJsError(t.message ?: "runBotGuard failed")
        }

        val genItBody = makeBotguardServiceRequest(
            "https://www.youtube.com/api/jnn/v1/GenerateIT",
            buildJsonArray {
                add(REQUEST_KEY)
                add(botguardResponse)
            }.toString(),
        )
        val (integrityToken, expirationTimeInSeconds) = parseIntegrityTokenData(genItBody)
        TrackLog.d(TAG, "Parsed integrity token; expires in $expirationTimeInSeconds sec")
        expirationInstant = Instant.now().plusSeconds(expirationTimeInSeconds).minus(10, ChronoUnit.MINUTES)

        try {
            session.evaluateStringAsync(
                """(function() {
                    window.integrityToken = $integrityToken;
                    return createPoTokenMinter(window.webPoSignalOutput, window.integrityToken).then(function() {
                        return "ok";
                    });
                })()""",
            )
        } catch (t: Throwable) {
            throw buildExceptionForJsError(t.message ?: "createPoTokenMinter failed")
        }
        initResumed.set(true)
        TrackLog.d(TAG, "poToken minter created successfully, initialization complete")
    }

    private suspend fun awaitPageTarget(port: Int, proc: Process): CdpTarget {
        val started = System.currentTimeMillis()
        while (true) {
            if (closed || !proc.isAlive) {
                throw PoTokenException("Headless browser exited before CDP became ready")
            }
            val found = withContext(Dispatchers.IO) { fetchPageTarget(port) }
            if (found != null) return found
            if (System.currentTimeMillis() - started > CDP_READY_TIMEOUT_MS) {
                throw PoTokenException("Headless browser CDP did not become ready in time")
            }
            delay(40)
        }
    }

    private fun fetchPageTarget(port: Int): CdpTarget? = runCatching {
        val req = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/json/list"))
            .timeout(Duration.ofSeconds(1))
            .GET()
            .build()
        val resp = cdpHttpClient.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() !in 200..299) return null
        val arr = cdpJson.parseToJsonElement(resp.body()).jsonArray
        for (el in arr) {
            val obj = el as? JsonObject ?: continue
            val type = obj["type"]?.jsonPrimitive?.contentOrNull
            val ws = obj["webSocketDebuggerUrl"]?.jsonPrimitive?.contentOrNull
            if (type == "page" && !ws.isNullOrBlank()) {
                return CdpTarget(webSocketUrl = ws)
            }
        }
        null
    }.getOrNull()

    private suspend fun makeBotguardServiceRequest(url: String, data: String): String {
        val request = okhttp3.Request.Builder()
            .post(data.toRequestBody())
            .headers(
                mapOf(
                    "User-Agent" to USER_AGENT,
                    "Accept" to "application/json",
                    "Content-Type" to "application/json+protobuf",
                    "x-goog-api-key" to GOOGLE_API_KEY,
                    "x-user-agent" to "grpc-web-javascript/0.1",
                ).toHeaders(),
            )
            .url(url)
            .build()
        val (httpCode, body) = withContext(Dispatchers.IO) {
            Http.client.newCall(request).execute().use { response ->
                response.code to if (response.code == 200) response.body.string() else null
            }
        }
        if (body.isNullOrEmpty()) {
            throw PoTokenException("Invalid botguard response (code=$httpCode, empty body)")
        }
        return body
    }

    override fun close() = close(PoTokenException("PoToken WebView closed"))

    private fun close(cause: Throwable) {
        val pending = synchronized(poTokenContinuations) {
            if (closed) return
            closed = true
            popAllPoTokenContinuations()
        }
        activeInstances.remove(this)
        pending.forEach { (_, cont) ->
            runCatching { cont.resumeWithException(cause) }
        }
        val activeSession = cdp
        cdp = null
        activeSession?.close(cause)
        scope.cancel()

        val proc = process
        process = null
        val dir = profileDir
        profileDir = null

        if (proc != null) {
            DesktopSystemBrowserSignIn.terminateProcessTree(
                proc,
                gracefulWaitMs = 300L,
                destroyWaitMs = 500L,
            )
        }
        if (dir != null) {
            val folder = dir.toFile()
            if (!runCatching { folder.deleteRecursively() }.getOrDefault(false)) {
                DesktopWebSignIn.enqueuePendingTempDir(folder)
            }
        }
    }

    private data class CdpTarget(val webSocketUrl: String)

    private class CdpSession private constructor(
        private val webSocket: WebSocket,
        private val pending: ConcurrentHashMap<Int, CompletableDeferred<JsonObject>>,
    ) {
        private val ids = AtomicInteger(0)

        suspend fun send(method: String, params: JsonObject = buildJsonObject {}): JsonObject {
            val id = ids.incrementAndGet()
            val deferred = CompletableDeferred<JsonObject>()
            pending[id] = deferred
            val payload = buildJsonObject {
                put("id", id)
                put("method", method)
                put("params", params)
            }.toString()
            try {
                webSocket.sendText(payload, true).whenComplete { _, err ->
                    if (err != null) {
                        pending.remove(id)?.completeExceptionally(err)
                    }
                }
                val response = deferred.await()
                response["error"]?.jsonObject?.let { errObj ->
                    val message = errObj["message"]?.jsonPrimitive?.contentOrNull ?: errObj.toString()
                    throw PoTokenException("CDP $method failed: $message")
                }
                return response["result"]?.jsonObject ?: buildJsonObject {}
            } finally {
                pending.remove(id)
            }
        }

        suspend fun evaluateStringAsync(expression: String): String {
            val result = send(
                "Runtime.evaluate",
                buildJsonObject {
                    put("expression", expression)
                    put("awaitPromise", true)
                    put("returnByValue", true)
                },
            )
            result["exceptionDetails"]?.jsonObject?.let { details ->
                val text = details["exception"]?.jsonObject?.get("description")?.jsonPrimitive?.contentOrNull
                    ?: details["text"]?.jsonPrimitive?.contentOrNull
                    ?: details.toString()
                throw PoTokenException(text)
            }
            val valueObj = result["result"]?.jsonObject
            return valueObj?.get("value")?.jsonPrimitive?.contentOrNull
                ?: valueObj?.get("description")?.jsonPrimitive?.contentOrNull
                ?: ""
        }

        fun close(cause: Throwable) {
            val keys = pending.keys.toList()
            for (k in keys) {
                pending.remove(k)?.completeExceptionally(cause)
            }
            runCatching { webSocket.abort() }
        }

        companion object {
            suspend fun connect(
                wsUrl: String,
                scope: CoroutineScope,
                onEvent: (method: String, params: JsonObject) -> Unit,
                onClosed: (reason: String) -> Unit,
            ): CdpSession {
                val pending = ConcurrentHashMap<Int, CompletableDeferred<JsonObject>>()
                val buffer = StringBuilder()
                val ws = withContext(Dispatchers.IO) {
                    val future = cdpHttpClient.newWebSocketBuilder()
                        .connectTimeout(Duration.ofSeconds(3))
                        .buildAsync(
                            URI(wsUrl),
                            object : WebSocket.Listener {
                                override fun onText(
                                    webSocket: WebSocket,
                                    data: CharSequence,
                                    last: Boolean,
                                ): CompletionStage<*> {
                                    buffer.append(data)
                                    if (last) {
                                        val raw = buffer.toString()
                                        buffer.setLength(0)
                                        runCatching {
                                            val obj = cdpJson.parseToJsonElement(raw).jsonObject
                                            val id = obj["id"]?.jsonPrimitive?.intOrNull
                                            if (id != null) {
                                                pending.remove(id)?.complete(obj)
                                            } else {
                                                val method = obj["method"]?.jsonPrimitive?.contentOrNull
                                                val params = obj["params"]?.jsonObject ?: buildJsonObject {}
                                                if (method != null) {
                                                    onEvent(method, params)
                                                }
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
                                    val msg = "CDP closed ($statusCode ${reason.orEmpty()})"
                                    pending.keys.toList().forEach { k ->
                                        pending.remove(k)?.completeExceptionally(PoTokenException(msg))
                                    }
                                    onClosed(msg)
                                    return CompletableFuture.completedFuture(null)
                                }

                                override fun onError(webSocket: WebSocket, error: Throwable) {
                                    val msg = error.message ?: error.javaClass.simpleName
                                    pending.keys.toList().forEach { k ->
                                        pending.remove(k)?.completeExceptionally(error)
                                    }
                                    onClosed(msg)
                                }
                            },
                        )
                    future.get(5, TimeUnit.SECONDS)
                }
                return CdpSession(ws, pending)
            }
        }
    }

    companion object {
        private const val TAG = "PoTokenWebView"
        private const val YOUTUBE_HOME_URL = "https://www.youtube.com/"
        private const val GOOGLE_API_KEY = "AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw"
        private const val REQUEST_KEY = "O43z0dpjhgX20SCx4KAo"
        private const val USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.3"
        private const val JS_INTERFACE = "PoTokenWebView"
        private const val CDP_READY_TIMEOUT_MS = 8_000L
        private const val INIT_TIMEOUT_MS = 45_000L
        private const val GENERATE_TIMEOUT_MS = 15_000L

        private val cdpJson = Json { ignoreUnknownKeys = true }
        private val cdpHttpClient: HttpClient by lazy {
            HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .build()
        }

        private val activeInstances = ConcurrentHashMap.newKeySet<DesktopPoTokenWebView>()

        init {
            runCatching {
                Runtime.getRuntime().addShutdownHook(
                    Thread(
                        {
                            activeInstances.toList().forEach { instance ->
                                runCatching { instance.close() }
                            }
                        },
                        "bitchord-potoken-cleanup",
                    ),
                )
            }
        }

        val available: Boolean get() = DesktopSystemBrowserSignIn.available

        internal fun createForTest(
            continuation: Continuation<DesktopPoTokenWebView>,
            dispatcher: CoroutineDispatcher = Dispatchers.Unconfined,
            scriptExecutor: (String) -> Unit = {},
        ): DesktopPoTokenWebView = DesktopPoTokenWebView(continuation, dispatcher, scriptExecutor)

        suspend fun getNewPoTokenGenerator(): DesktopPoTokenWebView {
            val noopCont = Continuation<DesktopPoTokenWebView>(kotlin.coroutines.EmptyCoroutineContext) {}
            val potWv = DesktopPoTokenWebView(noopCont, dispatcher = Dispatchers.IO, scriptExecutor = null)
            return try {
                withTimeout(INIT_TIMEOUT_MS) {
                    potWv.initializeLive()
                    potWv
                }
            } catch (e: TimeoutCancellationException) {
                TrackLog.e(TAG, "PoTokenWebView init timed out after ${INIT_TIMEOUT_MS}ms")
                closeQuietly(potWv)
                throw PoTokenException("PoTokenWebView init timed out after ${INIT_TIMEOUT_MS}ms")
            } catch (e: CancellationException) {
                closeQuietly(potWv)
                throw e
            } catch (t: Throwable) {
                closeQuietly(potWv)
                throw t
            }
        }

        private suspend fun closeQuietly(potWv: DesktopPoTokenWebView?) {
            if (potWv == null) return
            withContext(NonCancellable + Dispatchers.IO) {
                potWv.initResumed.set(true)
                potWv.close()
            }
        }
    }
}
