package com.music.bitchord.desktop

import com.music.bitchord.data.model.SearchResult
import com.music.bitchord.data.model.Song
import com.music.bitchord.data.runCatchingCancellable
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

@Serializable
internal data class DesktopSpineModule(
    @SerialName("id") val id: String = "",
    @SerialName("name") val name: String = "",
    @SerialName("author") val author: String = "",
    @SerialName("version") val version: String = "",
    @SerialName("type") val type: String = "MODULE",
    @SerialName("description") val description: String = "",
    @SerialName("tags") private val declaredTags: List<String> = emptyList(),
    @SerialName("labels") private val declaredLabels: List<String> = emptyList(),
    @SerialName("download") val download: String = "",
    @SerialName("trusted") val trusted: Boolean = false,
) {
    val tags: List<String> get() = if (declaredTags.isNotEmpty()) declaredTags else declaredLabels
}

@Serializable
private data class DesktopModuleSearchResponse(
    @SerialName("tracks") val tracks: List<DesktopModuleTrack> = emptyList(),
    @SerialName("total") val total: Int = 0,
)

@Serializable
private data class DesktopModuleTrack(
    @SerialName("id") val id: String = "",
    @SerialName("title") val title: String = "",
    @SerialName("artist") val artist: String = "",
    @SerialName("artistId") val artistId: String? = null,
    @SerialName("album") val album: String = "",
    @SerialName("albumId") val albumId: String? = null,
    @SerialName("albumCover") val albumCover: String? = null,
    @SerialName("duration") val duration: Int = 0,
    @SerialName("audioQuality") val audioQuality: String = "",
    @SerialName("format") val format: String = "",
    @SerialName("availableQualities") val availableQualities: List<String> = emptyList(),
)

@Serializable
private data class DesktopModuleStreamResponse(
    @SerialName("streamUrl") val streamUrl: String? = null,
    @SerialName("track") val track: DesktopModuleStreamTrack? = null,
    @SerialName("headers") val headers: Map<String, String> = emptyMap(),
)

@Serializable
private data class DesktopModuleStreamTrack(
    @SerialName("audioQuality") val audioQuality: String = "",
    @SerialName("mimeType") val mimeType: String? = null,
    @SerialName("bitDepth") val bitDepth: Int? = null,
    @SerialName("sampleRate") val sampleRate: Double? = null,
    @SerialName("bitrate") val bitrate: Int? = null,
)

internal data class DesktopHttpResponse(
    val status: Int,
    val body: String,
    val headers: Map<String, String>,
)

internal interface DesktopModuleRuntime : AutoCloseable {
    fun call(functionName: String, args: List<Any?>): String
}

/** A JSON object that must enter Graal as a guest value, not a host object. */
private data class DesktopJsJson(val value: String)

/** Minimal blocking HTTP bridge used only from the restricted module context. */
internal object DesktopModuleHttp {
    private const val USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"

    private val client = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(20))
        .followRedirects(HttpClient.Redirect.NORMAL)
        .build()

    fun get(url: String): DesktopHttpResponse = request(url, "GET", emptyMap(), null)

    fun request(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String?,
    ): DesktopHttpResponse {
        val builder = HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(30))
        val supplied = headers.keys.any { it.equals("user-agent", ignoreCase = true) }
        if (!supplied) builder.header("User-Agent", USER_AGENT)
        headers.forEach { (key, value) ->
            // Java's HTTP client rejects a few connection-managed headers.
            runCatching { builder.header(key, value) }
        }
        val publisher = if (body == null) {
            HttpRequest.BodyPublishers.noBody()
        } else {
            HttpRequest.BodyPublishers.ofString(body)
        }
        when (method.uppercase(Locale.ROOT)) {
            "POST" -> builder.POST(publisher)
            "PUT" -> builder.PUT(publisher)
            "DELETE" -> if (body == null) builder.DELETE() else builder.method("DELETE", publisher)
            "HEAD" -> builder.method("HEAD", HttpRequest.BodyPublishers.noBody())
            else -> builder.GET()
        }
        val response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString())
        return DesktopHttpResponse(
            status = response.statusCode(),
            body = response.body(),
            headers = response.headers().map().mapKeys { it.key.lowercase(Locale.ROOT) }
                .mapValues { it.value.joinToString(",") },
        )
    }
}

/** JVM host for the same module shape used by Android's Spine/Ricky sources (backed by QuickJS). */
internal class DesktopModuleEngine(
    private val jsCode: String,
    private val baseUrl: String,
) : DesktopModuleRuntime {
    private val json = Json
    private val dispatcher: ExecutorCoroutineDispatcher = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "bitchord-quickjs").apply { isDaemon = true }
    }.asCoroutineDispatcher()
    private val quickJs: QuickJs = QuickJs.create(dispatcher).apply {
        memoryLimit = ENGINE_MEMORY_LIMIT_BYTES
        maxStackSize = ENGINE_STACK_SIZE_BYTES
        evaluationTimeoutMillis = CALL_TIMEOUT_MS
    }

    init {
        try {
            quickJs.function<String>("__spine_fetch") { args ->
                val url = args.getOrNull(0)?.toString() ?: error("fetch requires a URL")
                val method = args.getOrNull(1)?.toString() ?: "GET"
                val headers = args.getOrNull(2)?.toString()?.let(::parseHeaders).orEmpty()
                val body = args.getOrNull(3)?.toString()
                val response = DesktopModuleHttp.request(resolveUrl(url), method, headers, body)
                buildJsonObject {
                    put("status", response.status)
                    put("ok", response.status in 200..299)
                    put("body", response.body)
                    put("headers", buildJsonObject {
                        response.headers.forEach { (key, value) -> put(key, value) }
                    })
                }.toString()
            }
            quickJs.function<Unit>("__spine_log") {
                // Module console output is intentionally ignored.
            }

            val cleanCode = preprocessModuleCode(jsCode)
            runBlocking(dispatcher) {
                quickJs.evaluate<Any?>(POLYFILLS)
                quickJs.evaluate<Any?>(
                    """
                    var __spine_iife_error = null;
                    globalThis.__spine_mod = (function() {
                        try {
                            var module = { exports: {} };
                            var exports = module.exports;
                            var self = {};
                            $cleanCode
                            if (module.exports && (module.exports.searchTracks || module.exports.getTrackStreamUrl)) {
                                return module.exports;
                            }
                            var named = {};
                            if (typeof searchTracks === 'function') named.searchTracks = searchTracks;
                            if (typeof getTrackStreamUrl === 'function') named.getTrackStreamUrl = getTrackStreamUrl;
                            return named;
                        } catch (e) {
                            __spine_iife_error = e && e.message ? e.message : String(e);
                            return {};
                        }
                    })();
                    """.trimIndent(),
                )
                val error = quickJs.evaluate<String>("String(__spine_iife_error || '')")
                check(error.isBlank()) { "Module init error: $error" }
                val exports = quickJs.evaluate<String>("Object.keys(__spine_mod).join(', ')")
                check("searchTracks" in exports || "getTrackStreamUrl" in exports) {
                    "Module has no supported exports"
                }
            }
        } catch (t: Throwable) {
            close()
            throw t
        }
    }

    override fun call(functionName: String, args: List<Any?>): String {
        val fnLiteral = json.encodeToString(functionName)
        val encodedArgs = args.joinToString(", ") { argument -> encodeJsArg(argument) }
        val script = """
            globalThis.__spine_call_done = false;
            globalThis.__spine_call_output = '';
            globalThis.__spine_call_error = '';
            (async function() {
                try {
                    var __mod = globalThis.__spine_mod;
                    var __fn = __mod && __mod[$fnLiteral];
                    if (typeof __fn !== 'function') {
                        throw new Error($fnLiteral + ' is not a function');
                    }
                    var __val = await Promise.resolve(__fn.apply(__mod, [$encodedArgs]));
                    globalThis.__spine_call_output = __val === undefined
                        ? 'null'
                        : (typeof __val === 'string' ? __val : JSON.stringify(__val));
                } catch (e) {
                    globalThis.__spine_call_error = e && e.message ? e.message : String(e);
                } finally {
                    globalThis.__spine_call_done = true;
                }
            })()
        """.trimIndent()
        return runBlocking(dispatcher) {
            quickJs.evaluate<Any?>(script)
            val done = quickJs.evaluate<Boolean>("Boolean(globalThis.__spine_call_done)")
            check(done) { "Module call did not settle: $functionName" }
            val error = quickJs.evaluate<String>("String(globalThis.__spine_call_error || '')")
            check(error.isBlank()) { error }
            quickJs.evaluate<String>("String(globalThis.__spine_call_output || '')")
        }
    }

    override fun close() {
        runCatching { quickJs.close() }
        runCatching { dispatcher.close() }
    }

    private fun encodeJsArg(argument: Any?): String = when (argument) {
        null -> "null"
        is DesktopJsJson -> "(${argument.value})"
        is Boolean, is Byte, is Short, is Int, is Long -> argument.toString()
        is Double -> if (argument.isFinite()) argument.toString() else "null"
        is Float -> if (argument.isFinite()) argument.toString() else "null"
        else -> json.encodeToString(argument.toString())
    }

    private fun resolveUrl(url: String): String {
        val candidate = URI.create(url)
        return if (candidate.isAbsolute) candidate.toString()
        else URI.create(baseUrl.trimEnd('/') + "/").resolve(candidate).toString()
    }

    private fun parseHeaders(raw: String): Map<String, String> = runCatching {
        val objectValue = Json.parseToJsonElement(raw).jsonObject
        objectValue.mapNotNull { (key, value) ->
            value.jsonPrimitive.contentOrNull?.let { key to it }
        }.toMap()
    }.getOrDefault(emptyMap())

    private companion object {
        const val CALL_TIMEOUT_MS = 45_000L
        const val ENGINE_MEMORY_LIMIT_BYTES = 32L * 1024L * 1024L
        const val ENGINE_STACK_SIZE_BYTES = 1024L * 1024L
        val EXPORT_TEMPLATE_REGEX = Regex("""^export\s+const\s+\w+\s*=\s*`""")
        val EXPORT_DEFAULT_REGEX = Regex("""\bexport\s+default\s+(?=function|class|const|let|var|async)""")
        val EXPORT_DECL_REGEX = Regex("""\bexport\s+(const|let|var|function|class|async)\b""")
        val EXPORT_BLOCK_REGEX = Regex("""\bexport\s*\{[^}]*\}\s*;?""")

        fun preprocessModuleCode(jsCode: String): String {
            val code = jsCode.trim()
            val template = EXPORT_TEMPLATE_REGEX.find(code)
            if (template != null) {
                val start = template.range.last + 1
                var index = start
                while (index < code.length) {
                    if (code[index] == '\\' && index + 1 < code.length) index += 2
                    else if (code[index] == '`') return code.substring(start, index).trim()
                    else index++
                }
            }
            return code
                .replace(EXPORT_DEFAULT_REGEX, "")
                .replace(EXPORT_DECL_REGEX, "$1")
                .replace(EXPORT_BLOCK_REGEX, "")
        }

        val POLYFILLS = """
            if (typeof globalThis.console === 'undefined') {
                globalThis.console = {
                    log: function() { __spine_log.apply(null, arguments); },
                    warn: function() { __spine_log.apply(null, arguments); },
                    error: function() { __spine_log.apply(null, arguments); },
                    info: function() { __spine_log.apply(null, arguments); }
                };
            }
            if (typeof AbortController === 'undefined') {
                var AbortController = function() { this.signal = { aborted: false }; };
                AbortController.prototype.abort = function() { this.signal.aborted = true; };
            }
            if (typeof atob === 'undefined') {
                var atob = function(input) {
                    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
                    var str = String(input).replace(/=+$/, '');
                    if (str.length % 4 === 1) throw new Error('Invalid base64 string');
                    var output = '';
                    for (var bc = 0, bs = 0, buffer, index = 0; (buffer = str.charAt(index++)); ) {
                        buffer = chars.indexOf(buffer);
                        if (buffer < 0) continue;
                        bs = bc % 4 ? bs * 64 + buffer : buffer;
                        if (bc++ % 4) output += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
                    }
                    return output;
                };
            }
            var fetch = function(url, options) {
                var method = 'GET';
                var headers = '{}';
                var body = null;
                if (options) {
                    method = options.method || 'GET';
                    if (options.headers) headers = JSON.stringify(options.headers);
                    if (options.body !== undefined && options.body !== null) {
                        body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
                    }
                    if (options.signal && options.signal.aborted) throw new Error('Aborted');
                }
                var raw = JSON.parse(__spine_fetch(String(url), method, headers, body));
                var responseBody = raw.body;
                return {
                    ok: raw.ok,
                    status: raw.status,
                    statusText: raw.ok ? 'OK' : 'Error',
                    json: function() { return JSON.parse(responseBody); },
                    text: function() { return responseBody; },
                    arrayBuffer: function() { throw new Error('arrayBuffer is not available in desktop modules'); },
                    clone: function() { return this; },
                    then: function(resolve, reject) {
                        try {
                            var response = this;
                            response.then = undefined;
                            return Promise.resolve(resolve(response));
                        }
                        catch (error) { return Promise.reject(error); }
                    },
                    headers: { get: function(key) { return raw.headers[String(key).toLowerCase()] || null; } }
                };
            };
            if (typeof setTimeout === 'undefined') {
                var setTimeout = function(fn) { if (typeof fn === 'function') fn(); return 0; };
                var clearTimeout = function() {};
            }
        """.trimIndent()
    }
}

internal class DesktopModuleManager(
    private val fetchText: (String) -> DesktopHttpResponse = DesktopModuleHttp::get,
    private val engineFactory: (String, String) -> DesktopModuleRuntime = ::DesktopModuleEngine,
    registerShutdownHook: Boolean = true,
) {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        explicitNulls = false
    }
    private val engines = ConcurrentHashMap<String, DesktopModuleRuntime>()
    private val locks = ConcurrentHashMap<String, Mutex>()
    private val loadLocks = ConcurrentHashMap<String, Mutex>()
    private val epoch = AtomicLong(0L)
    @Volatile private var cachedIndex: Pair<String, List<DesktopSpineModule>>? = null

    init {
        if (registerShutdownHook) {
            try {
                Runtime.getRuntime().addShutdownHook(
                    Thread(
                        { close() },
                        "bitchord-modules-shutdown",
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
    }

    suspend fun modules(indexUrl: String): Result<List<DesktopSpineModule>> = withContext(Dispatchers.IO) {
        runCatchingCancellable {
            cachedIndex?.takeIf { it.first == indexUrl }?.second?.let { return@runCatchingCancellable it }
            val response = fetchText(indexUrl)
            check(response.status in 200..299) { "Module index returned HTTP ${response.status}" }
            val modules = parseIndex(response.body)
            cachedIndex = indexUrl to modules
            modules
        }
    }

    /** The modules an index document lists. */
    internal fun parseIndex(body: String): List<DesktopSpineModule> {
        val root = json.decodeFromString(JsonObject.serializer(), body)
        return root.entries
            .filter { it.key.startsWith("category:") && it.key !in EXCLUDED_CATEGORIES }
            .flatMap { (_, value) ->
                runCatching {
                    json.decodeFromJsonElement<List<DesktopSpineModule>>(value)
                }.getOrDefault(emptyList())
            }
            .filter { it.id.isNotBlank() && it.download.isNotBlank() }
            .distinctBy(DesktopSpineModule::id)
    }

    suspend fun load(module: DesktopSpineModule, indexUrl: String): Result<DesktopModuleRuntime> =
        withContext(Dispatchers.IO) {
            runCatchingCancellable {
                val key = moduleKey(indexUrl, module.id)
                engines[key]?.let { return@runCatchingCancellable it }
                val loadLock = loadLocks.computeIfAbsent(key) { Mutex() }
                loadLock.withLock {
                    engines[key]?.let { return@withLock it }
                    val loadEpoch = epoch.get()
                    val downloadUrl = URI.create(indexUrl).resolve(module.download).toString()
                    val response = fetchText(downloadUrl)
                    check(response.status in 200..299) { "Module ${module.id} returned HTTP ${response.status}" }
                    val engine = engineFactory(response.body, URI.create(downloadUrl).resolve(".").toString())
                    if (epoch.get() != loadEpoch) {
                        runCatching { engine.close() }
                        error("Module manager closed while loading ${module.id}")
                    }
                    val previous = engines.putIfAbsent(key, engine)
                    if (previous != null) {
                        runCatching { engine.close() }
                        previous
                    } else {
                        locks.computeIfAbsent(key) { Mutex() }
                        engine
                    }
                }
            }
        }

    suspend fun call(
        module: DesktopSpineModule,
        indexUrl: String,
        functionName: String,
        args: List<Any?>,
    ): Result<String> {
        val engine = load(module, indexUrl).getOrElse { return Result.failure(it) }
        val lock = locks.computeIfAbsent(moduleKey(indexUrl, module.id)) { Mutex() }
        return runCatchingCancellable { lock.withLock { engine.call(functionName, args) } }
    }

    fun close() {
        epoch.incrementAndGet()
        val keys = engines.keys.toList()
        for (key in keys) {
            engines.remove(key)?.let { engine -> runCatching { engine.close() } }
        }
        locks.clear()
        loadLocks.clear()
        cachedIndex = null
    }

    private companion object {
        val EXCLUDED_CATEGORIES = setOf("category:artworks", "category:testing")

        fun moduleKey(indexUrl: String, moduleId: String): String = "$indexUrl::$moduleId"
    }
}

/** Desktop source adapter for the Android-compatible module-index protocol. */
internal object DesktopModuleSource {
    private const val TRACK_PREFIX = "module:"
    private const val SEPARATOR = "::"
    internal const val LOSSLESS = "LOSSLESS"
    internal const val DOLBY = "DOLBY"
    private const val HIGH = "HIGH"
    private const val LOW = "LOW"
    private val manager = DesktopModuleManager()
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

    internal data class ModuleTrackRef(
        val sourceId: String?,
        val moduleId: String,
        val trackId: String,
    )

    fun configured(config: DesktopSourceConfig): Boolean =
        config.kind.needsServer && config.baseUrl.isNotBlank()

    /**
     * The modules an index document lists, read without fetching it again — the sources editor has
     * the body in hand when it identifies a pasted URL.
     */
    internal fun parseIndex(body: String): List<DesktopSpineModule> = manager.parseIndex(body)

    suspend fun health(config: DesktopSourceConfig): Result<String> = manager.modules(config.baseUrl.trim()).mapCatching { modules ->
        check(modules.isNotEmpty()) { DesktopStrings["d_index_listed_no_modules", "The index listed no modules"] }
        DesktopStrings.format(
            "d_modules_available",
            modules.size,
            fallback = if (modules.size == 1) "%1\$d module available" else "%1\$d modules available",
        )
    }

    suspend fun search(config: DesktopSourceConfig, query: String, limit: Int): Result<List<SearchResult>> {
        if (!configured(config)) return Result.success(emptyList())
        val indexUrl = config.baseUrl.trim()
        val modules = manager.modules(indexUrl).getOrElse { return Result.failure(it) }
        return runCatchingCancellable {
            val perModule = coroutineScope {
                modules.map { module ->
                    async { searchModule(module, config.id, indexUrl, query, limit) }
                }.awaitAll()
            }
            interleave(perModule).take(limit)
        }
    }

    suspend fun stream(
        config: DesktopSourceConfig,
        song: Song,
        qualityOverride: String? = null,
    ): Result<DesktopStream?> {
        val reference = parseTrack(song.videoId)
            ?: return Result.failure(IllegalArgumentException("Malformed module track id"))
        if (reference.sourceId != null && reference.sourceId != config.id) {
            return Result.failure(IllegalArgumentException("Track belongs to another module source"))
        }
        val indexUrl = config.baseUrl.trim().takeIf(String::isNotBlank)
            ?: return Result.failure(IllegalStateException("No module index is configured"))
        val quality = (qualityOverride ?: DesktopPersistence().audioQuality().name)
            .uppercase(Locale.ROOT).let {
            when (it) {
                LOSSLESS -> LOSSLESS
                HIGH -> HIGH
                // Android's Medium and Low connection ceilings both map to the module's low tier
                // (the source contract has no Medium).
                "MEDIUM", LOW -> LOW
                else -> HIGH
            }
        }
        val module = manager.modules(indexUrl).getOrElse { return Result.failure(it) }
            .firstOrNull { it.id == reference.moduleId }
            ?: return Result.failure(IllegalStateException("Module ${reference.moduleId} is not in the configured index"))
        return manager.call(
            module,
            indexUrl,
            "getTrackStreamUrl",
            listOf(reference.trackId, quality, contextFor(quality, quality == LOSSLESS)),
        ).mapCatching { raw ->
            val response = json.decodeFromString<DesktopModuleStreamResponse>(raw)
            val url = response.streamUrl?.takeIf(String::isNotBlank)
                ?: error("Module ${module.name} returned no stream URL")
            val meta = response.track
            val format = DesktopStreamFormat(
                codec = codecOf(meta?.mimeType, meta?.audioQuality, url),
                kbps = meta?.bitrate ?: bitrateOf(meta?.audioQuality, url),
                sampleRateHz = meta?.sampleRate?.let { if (it < 1000) (it * 1000).toInt() else it.toInt() },
                bitDepth = meta?.bitDepth,
            )
            check(!malformed(url)) { "Module returned an invalid stream URL" }
            DesktopStream(url, format, response.headers, sourceId = config.id)
        }
    }

    fun close() = manager.close()

    fun reload() = manager.close()

    /** Finds a strict same-recording module copy for a YouTube-origin row. */
    suspend fun match(config: DesktopSourceConfig, song: Song): Song? =
        matches(config, song).firstOrNull()

    /** Every copy the configured modules hold of [song], most confident first. */
    suspend fun matches(config: DesktopSourceConfig, song: Song): List<Song> {
        if (!configured(config) || song.title.isBlank() || song.isVideo) return emptyList()
        val indexUrl = config.baseUrl.trim().takeIf(String::isNotBlank) ?: return emptyList()
        val modules = manager.modules(indexUrl).getOrDefault(emptyList())
        for (query in DesktopTrackMatcher.queries(song)) {
            // Preserve the configured index order.
            for (module in modules) {
                val candidates = searchModule(module, config.id, indexUrl, query, 25)
                    .mapNotNull { (it as? SearchResult.Track)?.song }
                DesktopTrackMatcher.ranked(candidates, song).ifEmpty { null }?.let { return it }
            }
        }
        return emptyList()
    }

    private suspend fun searchModule(
        module: DesktopSpineModule,
        sourceId: String,
        indexUrl: String,
        query: String,
        limit: Int,
    ): List<SearchResult> = manager.call(
        module,
        indexUrl,
        "searchTracks",
        // Search has no quality preference in Android's module contract; quality is selected only
        // for the stream call.
        listOf(query, limit, contextFor()),
    ).getOrDefault("{\"tracks\":[]}").let { raw ->
        runCatching {
            json.decodeFromString<DesktopModuleSearchResponse>(raw).tracks.map { it.toSearchResult(sourceId, module) }
        }.getOrDefault(emptyList())
    }

    private fun DesktopModuleTrack.toSearchResult(sourceId: String, module: DesktopSpineModule): SearchResult.Track =
        SearchResult.Track(
            Song(
                videoId = TRACK_PREFIX + sourceId + SEPARATOR + module.id + SEPARATOR + id,
                title = title,
                artist = artist.ifBlank { "Unknown Artist" },
                artistId = artistId,
                albumId = albumId,
                albumName = album.ifBlank { null },
                thumbnailUrl = albumCover,
                durationText = duration.takeIf { it > 0 }?.let { "${it / 60}:${(it % 60).toString().padStart(2, '0')}" },
                sourceQuality = qualityTier("$audioQuality $format")
                    ?: availableQualities.maxByOrNull { qualityRank(it) }?.let(::qualityTier),
            ),
        )

    private fun interleave(lists: List<List<SearchResult>>): List<SearchResult> = buildList {
        var rank = 0
        while (lists.any { it.size > rank }) {
            lists.forEach { it.getOrNull(rank)?.let(::add) }
            rank++
        }
    }

    internal fun parseTrack(videoId: String): ModuleTrackRef? {
        if (!videoId.startsWith(TRACK_PREFIX)) return null
        val encoded = videoId.removePrefix(TRACK_PREFIX)
        val first = encoded.indexOf(SEPARATOR)
        if (first < 1) return null
        val firstPart = encoded.substring(0, first)
        val remainder = encoded.substring(first + SEPARATOR.length)
        val second = remainder.indexOf(SEPARATOR)
        return if (second < 1) {
            // Track ids written by the first desktop implementation omitted the source id.
            ModuleTrackRef(null, firstPart, remainder)
        } else {
            ModuleTrackRef(firstPart, remainder.substring(0, second), remainder.substring(second + SEPARATOR.length))
        }
    }

    private fun contextFor(quality: String = "", strict: Boolean = false): DesktopJsJson = DesktopJsJson(buildJsonObject {
        put("settings", buildJsonObject {
            if (quality.isNotBlank()) put("quality", buildJsonObject { put("value", quality) })
            if (quality.isNotBlank()) {
                put("fallbackMode", buildJsonObject { put("value", if (strict) "strict" else "flexible") })
            }
        })
    }.toString())

    internal fun qualityTier(text: String): String? {
        val value = text.uppercase(Locale.ROOT)
        return when {
            "ATMOS" in value || "DOLBY" in value || "EAC3" in value || "E-AC-3" in value -> DOLBY
            "LOSSLESS" in value || "FLAC" in value || "ALAC" in value ||
                "HI-RES" in value || "HIRES" in value || "24-BIT" in value -> LOSSLESS
            HIGH_KBPS_REGEX.containsMatchIn(value) || "HIGH" in value -> HIGH
            LOW_KBPS_REGEX.containsMatchIn(value) || "LOW" in value -> LOW
            else -> null
        }
    }

    private fun qualityRank(value: String): Int = when (qualityTier(value)) {
        DOLBY -> 4
        LOSSLESS -> 3
        HIGH -> 2
        LOW -> 1
        else -> 0
    }

    private fun codecOf(mime: String?, quality: String?, url: String): String? =
        mime?.substringAfterLast('/')?.substringBefore(';')?.lowercase(Locale.ROOT)
            ?.takeIf(String::isNotBlank)
            ?: if (qualityTier(quality.orEmpty()) == LOSSLESS) "flac"
            else url.substringBefore('?').substringAfterLast('.')
                .lowercase(Locale.ROOT).takeIf { it in AUDIO_EXTENSIONS }

    private fun bitrateOf(quality: String?, url: String): Int? {
        val text = "${quality.orEmpty()} $url"
        return BITRATE_KBPS_REGEX
            .find(text)?.groupValues?.get(1)?.toIntOrNull()
            ?: when (qualityTier(quality.orEmpty())) { HIGH -> 320; LOW -> 128; else -> null }
    }

    /** Rejects the malformed/error URLs the Android module source rejects. */
    private fun malformed(url: String): Boolean {
        val parsed = runCatching { URI.create(url) }.getOrNull() ?: return true
        if (parsed.scheme !in setOf("http", "https") || parsed.host.isNullOrBlank()) return true
        val origin = "${parsed.scheme}://${parsed.rawAuthority}"
        val pathStart = url.indexOf('/', url.indexOf("://") + 3)
        return pathStart >= 0 && url.indexOf(origin, pathStart) >= 0
    }

    private val HIGH_KBPS_REGEX = Regex("\\b(320|256|192)\\s*KBPS\\b")
    private val LOW_KBPS_REGEX = Regex("\\b(64|96|128)\\s*KBPS\\b")
    private val BITRATE_KBPS_REGEX = Regex(
        "\\b(8|16|32|48|64|96|128|160|192|256|320|512|768|1411)\\s*kbps\\b",
        RegexOption.IGNORE_CASE,
    )
    private val AUDIO_EXTENSIONS = setOf("flac", "alac", "wav", "aiff", "mp3", "aac", "m4a", "webm", "opus")
}
