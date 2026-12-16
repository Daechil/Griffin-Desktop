package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.OriginalNames
import com.music.bitchord.data.model.Song
import com.music.bitchord.data.runCatchingCancellable
import com.music.bitchord.data.sources.TrackMatcher
import com.music.bitchord.data.sources.lossless.LosslessProvider
import com.music.bitchord.data.sources.lossless.LosslessStore
import com.sun.net.httpserver.HttpServer
import io.ktor.http.Url
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/** Fine-grained progress of the browser-backed Tidal/Qobuz verification flow. */
internal enum class DesktopLosslessStage {
    PREPARING,
    WAITING_BROWSER,
    BROWSER_UNREACHABLE,
    POPUP_BLOCKED,
    POPUP_CLOSED,
    TAB_CLOSED,
    BROWSER_DISCONNECTED,
    EXCHANGING,
}

/**
 * KO: the desktop side of the built-in Tidal/Qobuz sources the phone has — where their broker
 * sessions are kept, the browser hand-off that verifies them, and the stream/match calls the
 * source registry makes. The broker and catalogue code is the phone's own, in shared. Ported from
 * GripS's desktop (DesktopLossless).
 */
internal object DesktopLossless {

    private const val PREFIX = "lossless:"
    private const val KEY_AUTO_VERIFY = "lossless_auto_verify"

    private val persistence get() = DesktopPersistence.shared

    private val _autoVerify = MutableStateFlow(false)

    /**
     * As the phone's "만료되면 자동으로 다시 인증": when an enabled Tidal/Qobuz source is not
     * verified while the window is in front, the check opens by itself.
     */
    val autoVerify: StateFlow<Boolean> get() = _autoVerify

    private val _lastPersistError = MutableStateFlow<String?>(null)

    /** Non-null when saving a lossless session failed (for example, Windows DPAPI returned null). */
    val lastPersistError: StateFlow<String?> get() = _lastPersistError

    private val manifestLock = Any()
    private val manifestOrder = HashMap<String, Long>()
    private var manifestSeq = 0L

    fun setAutoVerify(on: Boolean) {
        persistence.saveBoolean(KEY_AUTO_VERIFY, on)
        _autoVerify.value = on
    }

    /** Sessions live beside the source list, sealed with DPAPI on Windows as that list is. */
    fun install(
        store: DesktopPersistence = persistence,
        isWindows: Boolean = DesktopPlatform.isWindows,
        protect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::protect,
        unprotect: (ByteArray) -> ByteArray? = DesktopWindowsCrypto::unprotect,
    ) {
        cleanupStaleManifests()
        LosslessStore.read = { key ->
            store.string("lossless_$key").takeIf(String::isNotBlank)?.let { stored ->
                if (!isWindows) {
                    stored
                } else {
                    val payload = stored.removePrefix(DesktopSecretStore.DPAPI_PREFIX)
                    runCatching { Base64.getDecoder().decode(payload) }.getOrNull()
                        ?.let(unprotect)?.toString(StandardCharsets.UTF_8)
                }
            }
        }
        LosslessStore.write = { key, value ->
            when {
                value.isNullOrEmpty() -> {
                    store.removeString("lossless_$key")
                    _lastPersistError.value = null
                }
                !isWindows -> {
                    store.saveString("lossless_$key", value)
                    _lastPersistError.value = null
                }
                else -> {
                    val sealed = protect(value.toByteArray(StandardCharsets.UTF_8))
                        ?.let(Base64.getEncoder()::encodeToString)
                    if (sealed == null) {
                        val message = "lossless: Windows DPAPI protect failed for '$key'; previous session preserved"
                        DesktopTrackLog.log(message)
                        _lastPersistError.value = message
                    } else {
                        store.saveString("lossless_$key", sealed)
                        _lastPersistError.value = null
                    }
                }
            }
        }
        LosslessStore.manifestFile = { name, mpd -> manifestFile(name, mpd) }
        _autoVerify.value = store.boolean(KEY_AUTO_VERIFY, false)
        LosslessProvider.all.forEach { it.session.reload() }
    }

    private fun defaultManifestDir(): File = File(System.getProperty("java.io.tmpdir"), "griffin-manifests")

    /**
     * Removes stale temporary `.mpd` manifests from previous sessions and trims the directory to
     * at most [maxEntries] most-recent files without relying on `File.deleteOnExit()`.
     */
    internal fun cleanupStaleManifests(
        dir: File = defaultManifestDir(),
        maxAgeMs: Long = MANIFEST_MAX_AGE_MS,
        maxEntries: Int = MAX_MANIFEST_FILES,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        synchronized(manifestLock) {
            runCatching {
                if (!dir.isDirectory) return
                val manifests = dir.listFiles()
                    ?.filter { it.isFile && it.name.endsWith(".mpd", ignoreCase = true) }
                    .orEmpty()
                manifests.forEach { file ->
                    if (nowMs - file.lastModified() >= maxAgeMs) {
                        file.delete()
                        manifestOrder.remove(file.absolutePath)
                    }
                }
                pruneManifestDirLocked(dir, maxEntries = maxEntries, keepFile = null)
            }
        }
    }

    /** FFmpeg's DASH demuxer opens a local manifest; its segment URLs are absolute. */
    internal fun manifestFile(
        name: String,
        mpd: String,
        dir: File = defaultManifestDir(),
        maxEntries: Int = MAX_MANIFEST_FILES,
    ): String? = synchronized(manifestLock) {
        runCatching {
            dir.mkdirs()
            val target = File(dir, name)
            target.writeText(mpd)
            target.setLastModified(System.currentTimeMillis())
            manifestOrder[target.absolutePath] = ++manifestSeq
            pruneManifestDirLocked(dir, maxEntries = maxEntries, keepFile = target)
            target.absolutePath
        }.getOrNull()
    }

    private fun pruneManifestDirLocked(dir: File, maxEntries: Int, keepFile: File?) {
        val limit = maxEntries.coerceAtLeast(1)
        val manifests = dir.listFiles()
            ?.filter { it.isFile && it.name.endsWith(".mpd", ignoreCase = true) }
            .orEmpty()
        if (manifests.size <= limit) return
        val keepPath = keepFile?.absolutePath
        val ordered = manifests.sortedWith(
            compareByDescending<File> { it.absolutePath == keepPath }
                .thenByDescending { manifestOrder[it.absolutePath] != null }
                .thenByDescending { manifestOrder[it.absolutePath] ?: Long.MIN_VALUE }
                .thenByDescending { it.lastModified() }
                .thenByDescending { it.name },
        )
        ordered.drop(limit).forEach { stale ->
            stale.delete()
            manifestOrder.remove(stale.absolutePath)
        }
    }

    fun provider(kind: DesktopSourceKind): LosslessProvider =
        if (kind == DesktopSourceKind.QOBUZ) LosslessProvider.Qobuz else LosslessProvider.Tidal

    fun kindOf(provider: LosslessProvider): DesktopSourceKind =
        if (provider == LosslessProvider.Qobuz) DesktopSourceKind.QOBUZ else DesktopSourceKind.TIDAL

    fun isLossless(kind: DesktopSourceKind): Boolean = kind == DesktopSourceKind.TIDAL || kind == DesktopSourceKind.QOBUZ

    fun verified(kind: DesktopSourceKind): Boolean = provider(kind).session.verified.value

    /**
     * [song]'s copies in [kind]'s catalogue, most confident first; none while unverified. A catalogue
     * that answered and had nothing is asked again under the song's other-language names, taking only
     * rows within [FALLBACK_LENGTH_SEC] of a known runtime. [allowClaude] false keeps that to the
     * free lookups, for a listener waiting on the first note.
     */
    suspend fun matches(kind: DesktopSourceKind, song: Song, allowClaude: Boolean = true): List<TrackMatcher.ScoredMatch> {
        if (song.title.isBlank() || song.isVideo || TrackMatcher.isUnnamed(song.artist)) return emptyList()
        val provider = provider(kind)
        if (!provider.session.verified.value) return emptyList()
        return scoredRows(
            label = provider.label,
            song = song,
            search = { search(kind, it, 10) },
            stillVerified = { provider.session.verified.value },
            allowClaude = allowClaude,
        )
    }

    /** Where a missed song's other-language names come from; replaced in tests. */
    @Volatile
    internal var otherNames: suspend (Song, Boolean, suspend (OriginalNames.Name) -> Boolean) -> Unit =
        { song, allowClaude, onCandidate ->
            OriginalNames.forCrossCatalogue(
                song.videoId,
                song.title,
                song.artist,
                TrackMatcher.secondsOf(song.durationText),
                allowClaude = allowClaude,
                onCandidate = onCandidate,
            )
        }

    internal suspend fun matchRows(
        label: String,
        song: Song,
        search: suspend (String) -> List<Song>,
        stillVerified: () -> Boolean = { true },
        allowClaude: Boolean = true,
    ): List<Song> = scoredRows(label, song, search, stillVerified, allowClaude).map { it.song }

    /** Preserve the name used for the successful search when computing confidence. */
    internal suspend fun scoredRows(
        label: String,
        song: Song,
        search: suspend (String) -> List<Song>,
        stillVerified: () -> Boolean = { true },
        allowClaude: Boolean = true,
    ): List<TrackMatcher.ScoredMatch> {
        if (TrackMatcher.isUnnamed(song.artist)) return emptyList()
        var failed = false
        suspend fun lookUp(asked: Song, accept: (Song) -> Boolean = { true }): List<TrackMatcher.ScoredMatch> {
            for (query in DesktopTrackMatcher.queries(asked)) {
                val candidates = runCatchingCancellable { search(query) }
                    .onFailure {
                        failed = true
                        DesktopTrackLog.log("$label: search '$query' failed: ${it.message}")
                    }
                    .getOrDefault(emptyList())
                val matches = TrackMatcher.rankedForSource(candidates, TrackMatcher.targetOf(asked))
                    .filter { accept(it.song) }
                if (matches.isNotEmpty()) return matches
            }
            return emptyList()
        }

        var found = lookUp(song)
        if (found.isNotEmpty() || failed || !stillVerified()) return found
        val timed = TrackMatcher.secondsOf(song.durationText) != null
        otherNames(song, allowClaude) { alt ->
            if (TrackMatcher.isUnnamed(alt.artist)) return@otherNames false
            found = lookUp(song.copy(title = alt.title, artist = alt.artist)) {
                // No runtime to check the other name against: the row has to credit the queued artist.
                if (timed) DesktopTrackMatcher.withinSeconds(it, song, FALLBACK_LENGTH_SEC)
                else TrackMatcher.sharesArtist(song.artist, it.artist)
            }
            if (found.isNotEmpty()) {
                DesktopTrackLog.log("$label: '${song.title}' -> '${alt.title}' / '${alt.artist}' matched")
            }
            found.isNotEmpty() || failed
        }
        return found
    }

    /** [kind]'s catalogue rows for [query], as playable songs; none while unverified. Throws on a failed search. */
    suspend fun search(kind: DesktopSourceKind, query: String, limit: Int): List<Song> {
        val provider = provider(kind)
        if (!provider.session.verified.value || query.isBlank()) return emptyList()
        return provider.search(query, limit).map { track ->
            Song(
                videoId = "$PREFIX${provider.id}:${track.id}",
                title = track.title,
                artist = track.artist,
                albumName = track.album,
                thumbnailUrl = track.coverUrl,
                durationText = track.durationSec?.let { "${it / 60}:${(it % 60).toString().padStart(2, '0')}" },
                sourceQuality = "LOSSLESS",
                isExplicit = track.explicit,
            )
        }
    }

    /** Whether [song] is a row from [kind]'s catalogue. */
    fun owns(kind: DesktopSourceKind, song: Song): Boolean =
        song.videoId.startsWith("$PREFIX${provider(kind).id}:")

    suspend fun stream(config: DesktopSourceConfig, song: Song): Result<DesktopStream?> = runCatchingCancellable {
        val provider = provider(config.kind)
        val id = song.videoId.removePrefix("$PREFIX${provider.id}:").takeIf { it != song.videoId } ?: return@runCatchingCancellable null
        val stream = provider.stream(id) ?: run {
            DesktopTrackLog.log("${provider.label}: no lossless stream for track $id")
            return@runCatchingCancellable null
        }
        DesktopTrackLog.log("${provider.label}: streaming ${stream.format.summary} for '${song.title}'")
        DesktopStream(
            url = stream.url,
            format = DesktopStreamFormat(
                codec = stream.format.codec,
                sampleRateHz = stream.format.sampleRateHz,
                bitDepth = stream.format.bitDepth,
            ),
            sourceId = config.id,
            transport = stream.transport,
        )
    }.onFailure {
        DesktopTrackLog.log("${provider(config.kind).label}: stream failed: ${it.message}")
    }

    /**
     * Runs the captcha in the listener's own browser, where they complete it themselves: the check
     * does not pass in JavaFX's WebKit. Tracks popup close, tab close, popup block, and browser
     * heartbeat so Griffin never waits silently on a closed window. Throws on timeout.
     */
    suspend fun verify(
        kind: DesktopSourceKind,
        onRelayReady: (String) -> Unit = {},
        onStage: (DesktopLosslessStage) -> Unit = {},
    ) {
        val provider = provider(kind)
        runLoopbackVerification(
            label = provider.label,
            fetchChallenge = { callbackUrl -> provider.session.verificationUrl(callbackUrl) },
            completeGrant = { grant -> provider.session.completeGrant(grant) },
            onRelayReady = onRelayReady,
            onStage = onStage,
        )
    }

    internal suspend fun runLoopbackVerification(
        label: String,
        fetchChallenge: suspend (callbackUrl: String) -> String,
        completeGrant: suspend (String) -> Unit,
        openBrowser: (String) -> Result<Unit> = DesktopExternalLinks::open,
        onRelayReady: (String) -> Unit = {},
        onStage: (DesktopLosslessStage) -> Unit = {},
        preferredPort: Int = PREFERRED_LOOPBACK_PORT,
        verifyTimeoutMs: Long = VERIFY_TIMEOUT_MS,
        firstLoadTimeoutMs: Long = FIRST_LOAD_TIMEOUT_MS,
        tabCloseGraceMs: Long = TAB_CLOSE_GRACE_MS,
        heartbeatTimeoutMs: Long = HEARTBEAT_TIMEOUT_MS,
    ) {
        onStage(DesktopLosslessStage.PREPARING)
        val grant = CompletableDeferred<String>()
        // Only the page this call served knows it; any other request to the port is ignored.
        val token = java.util.UUID.randomUUID().toString().replace("-", "")
        val server = createLoopbackServer(preferredPort)
        val origin = "http://127.0.0.1:${server.address.port}"
        val relayUrl = "$origin/?t=$token"
        val callbackUrl = "$origin/session-grant/$token"
        val challenge = AtomicReference("")
        val pageLoaded = AtomicBoolean(false)
        val lastHeartbeatMs = AtomicLong(0L)
        val tabClosedAtMs = AtomicLong(0L)
        val currentStage = AtomicReference(DesktopLosslessStage.PREPARING)

        fun reportStage(stage: DesktopLosslessStage) {
            while (true) {
                val prev = currentStage.get()
                if (prev == stage) return
                if (currentStage.compareAndSet(prev, stage)) {
                    onStage(stage)
                    return
                }
            }
        }

        server.createContext("/") { exchange ->
            var pendingGrant: String? = null
            var headersSent = false
            try {
                val path = exchange.requestURI.rawPath ?: exchange.requestURI.path.orEmpty()
                val params = Url("$origin$path?${exchange.requestURI.rawQuery.orEmpty()}").parameters
                var status = 200
                var contentType = "text/plain; charset=utf-8"
                val bodyText: String
                when {
                    path == "/session-grant/$token" -> {
                        contentType = "text/html; charset=utf-8"
                        val receivedGrant = params["grant"]?.takeIf { it.startsWith("gr_") }
                        if (receivedGrant != null) {
                            pendingGrant = receivedGrant
                            bodyText = completePage(label, ok = true)
                        } else {
                            status = 400
                            bodyText = completePage(label, ok = false)
                        }
                    }
                    params["t"] != token -> {
                        status = 404
                        bodyText = "Not found"
                    }
                    path == "/grant" -> {
                        pendingGrant = params["grant"]?.takeIf { it.startsWith("gr_") }
                        bodyText = "ok"
                    }
                    path == "/ping" -> {
                        pageLoaded.set(true)
                        lastHeartbeatMs.set(System.currentTimeMillis())
                        tabClosedAtMs.set(0L)
                        val prev = currentStage.get()
                        if (prev == DesktopLosslessStage.BROWSER_UNREACHABLE ||
                            prev == DesktopLosslessStage.TAB_CLOSED ||
                            prev == DesktopLosslessStage.BROWSER_DISCONNECTED
                        ) {
                            reportStage(DesktopLosslessStage.WAITING_BROWSER)
                        }
                        bodyText = "ok"
                    }
                    path == "/status" -> {
                        pageLoaded.set(true)
                        lastHeartbeatMs.set(System.currentTimeMillis())
                        when (params["event"]) {
                            "popup_opened" -> {
                                tabClosedAtMs.set(0L)
                                reportStage(DesktopLosslessStage.WAITING_BROWSER)
                            }
                            "popup_blocked" -> {
                                tabClosedAtMs.set(0L)
                                reportStage(DesktopLosslessStage.POPUP_BLOCKED)
                            }
                            "popup_closed" -> {
                                tabClosedAtMs.set(0L)
                                reportStage(DesktopLosslessStage.POPUP_CLOSED)
                            }
                            "tab_closed" -> {
                                tabClosedAtMs.set(System.currentTimeMillis())
                            }
                        }
                        bodyText = "ok"
                    }
                    else -> {
                        contentType = "text/html; charset=utf-8"
                        pageLoaded.set(true)
                        lastHeartbeatMs.set(System.currentTimeMillis())
                        tabClosedAtMs.set(0L)
                        reportStage(DesktopLosslessStage.WAITING_BROWSER)
                        bodyText = verifyPage(label, challenge.get(), token)
                    }
                }
                val bytes = bodyText.toByteArray(StandardCharsets.UTF_8)
                exchange.responseHeaders.add("Content-Type", contentType)
                exchange.responseHeaders.add("Cache-Control", "no-store")
                headersSent = true
                exchange.sendResponseHeaders(status, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            } catch (error: Exception) {
                DesktopTrackLog.log("$label: loopback handler failed: ${error.message}")
                if (!headersSent) {
                    runCatching {
                        val bytes = "Bad Request".toByteArray(StandardCharsets.UTF_8)
                        exchange.responseHeaders.add("Content-Type", "text/plain; charset=utf-8")
                        exchange.sendResponseHeaders(400, bytes.size.toLong())
                        exchange.responseBody.use { it.write(bytes) }
                    }
                }
            } finally {
                runCatching { exchange.close() }
                // Notify waiter only after the HTTP response has been completely flushed so
                // server.stop() in `finally` never truncates the browser's response socket —
                // and still notify it when the browser hung up before the reply went out.
                pendingGrant?.let(grant::complete)
            }
        }

        server.start()
        try {
            // Broker may grant a session outright ("") with no captcha page needed.
            val challengeUrl = fetchChallenge(callbackUrl)
            if (challengeUrl.isEmpty()) return
            challenge.set(challengeUrl)
            onRelayReady(relayUrl)
            reportStage(DesktopLosslessStage.WAITING_BROWSER)
            val openedAt = System.currentTimeMillis()
            openBrowser(relayUrl).onFailure {
                DesktopTrackLog.log("$label: browser open failed (${it.message})")
                reportStage(DesktopLosslessStage.BROWSER_UNREACHABLE)
            }
            DesktopTrackLog.log("$label: verification opened in the browser; waiting for it to finish")

            val received = coroutineScope {
                val monitor = launch {
                    while (isActive && !grant.isCompleted) {
                        delay(MONITOR_POLL_MS)
                        val now = System.currentTimeMillis()
                        if (!pageLoaded.get() && now - openedAt >= firstLoadTimeoutMs) {
                            reportStage(DesktopLosslessStage.BROWSER_UNREACHABLE)
                        }
                        val closedAt = tabClosedAtMs.get()
                        if (closedAt > 0L && now - closedAt >= tabCloseGraceMs) {
                            reportStage(DesktopLosslessStage.TAB_CLOSED)
                        }
                        val pingAt = lastHeartbeatMs.get()
                        if (pageLoaded.get() && closedAt == 0L && pingAt > 0L && now - pingAt >= heartbeatTimeoutMs) {
                            reportStage(DesktopLosslessStage.BROWSER_DISCONNECTED)
                        }
                    }
                }
                try {
                    withTimeout(verifyTimeoutMs) { grant.await() }
                } finally {
                    monitor.cancel()
                }
            }

            reportStage(DesktopLosslessStage.EXCHANGING)
            completeGrant(received)
            DesktopTrackLog.log("$label: verified")
        } finally {
            server.stop(0)
        }
    }

    private fun completePage(label: String, ok: Boolean): String {
        val title = DesktopStrings.format("d_lossless_page_title", label, fallback = "Verify %1\$s")
        val text = if (ok) {
            DesktopStrings.format(
                "d_lossless_page_done",
                label,
                fallback = "%1\$s is verified. You can close this tab and return to Griffin.",
            )
        } else {
            DesktopStrings["lossless_verify_failed", "Verification failed"]
        }
        val lang = if (DesktopStrings.resolvedTag() == "ko") "ko" else "en"
        val autoClose = if (ok) "<script>setTimeout(function(){try{window.close();}catch(_){}},400);</script>" else ""
        return """<!doctype html><html lang="$lang"><head><meta charset="utf-8"><title>${escape(title)} · Griffin</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#f4f4f5;font:15px/1.55 "Malgun Gothic",system-ui,sans-serif}
main{text-align:center;max-width:440px;padding:32px;background:#18181b;border:1px solid rgba(255,255,255,.1);border-radius:16px}
h1{margin:0 0 12px;font-size:20px}p{margin:0;color:#a1a1aa}</style></head><body><main><h1>${escape(title)}</h1>
<p>${escape(text)}</p>$autoClose</main></body></html>"""
    }

    private fun verifyPage(label: String, challenge: String, token: String): String {
        val target = kotlinx.serialization.json.JsonPrimitive(challenge).toString()
        fun js(text: String) = kotlinx.serialization.json.JsonPrimitive(text).toString()
        val title = DesktopStrings.format("d_lossless_page_title", label, fallback = "Verify %1\$s")
        val intro = DesktopStrings[
            "d_lossless_page_intro",
            "A Cloudflare check opens in a small window. Complete it there and Griffin finishes by itself.",
        ]
        val open = DesktopStrings["d_lossless_page_open", "Open the check"]
        val blocked = DesktopStrings["d_lossless_page_blocked", "Your browser blocked the window. Press the button to open it."]
        val popupClosedText = DesktopStrings[
            "d_lossless_page_popup_closed",
            "The check window was closed. Press the button below to open it again.",
        ]
        val doneText = DesktopStrings.format(
            "d_lossless_page_done",
            label,
            fallback = "%1\$s is verified. You can close this tab and return to Griffin.",
        )
        val lang = if (DesktopStrings.resolvedTag() == "ko") "ko" else "en"
        return """<!doctype html><html lang="$lang"><head><meta charset="utf-8"><title>${escape(title)} · Griffin</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#f4f4f5;font:15px/1.55 "Malgun Gothic",system-ui,sans-serif}
main{text-align:center;max-width:440px;padding:32px;background:#18181b;border:1px solid rgba(255,255,255,.1);border-radius:16px;box-shadow:0 16px 40px rgba(0,0,0,.45)}
h1{margin:0 0 12px;font-size:20px;font-weight:700}p{margin:0 0 22px;color:#a1a1aa}p.warn{color:#fca5a5}
button{font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:999px;background:#fff;color:#09090b;cursor:pointer}
button:hover{background:#e4e4e7}</style></head><body><main><h1>${escape(title)}</h1>
<p id="s">${escape(intro)}</p>
<button id="b">${escape(open)}</button></main><script>
var s=document.getElementById('s'),b=document.getElementById('b'),w=null,done=false,ticks=0;
function setStatus(txt,warn){ s.textContent=txt; s.className=warn?'warn':''; }
function report(ev){ try{ fetch('/status?t=$token&event='+ev,{keepalive:true}).catch(function(){}); }catch(_){} }
function openCheck(){
  w=window.open($target,'zarz','width=520,height=760');
  if(!w){ setStatus(${js(blocked)},true); report('popup_blocked'); }
  else { setStatus(${js(intro)},false); report('popup_opened'); }
}
b.onclick=openCheck; openCheck();
setInterval(function(){
  if(done) return;
  ticks++;
  if(ticks%6===0){ fetch('/ping?t=$token').catch(function(){}); }
  if(w&&w.closed){
    w=null;
    setStatus(${js(popupClosedText)},true);
    report('popup_closed');
  }
},500);
window.addEventListener('pagehide',function(){
  if(!done&&navigator.sendBeacon){ navigator.sendBeacon('/status?t=$token&event=tab_closed'); }
});
window.addEventListener('message',function(e){
  if(done||e.origin!=='https://api.zarz.moe'||!e.data||e.data.type!=='zarz_grant')return;
  done=true; b.hidden=true;
  try{ if(w&&!w.closed) w.close(); }catch(_){}
  fetch('/grant?t=$token&grant='+encodeURIComponent(e.data.grant)).then(function(){
    setStatus(${js(doneText)},false);
    setTimeout(function(){ try{ window.close(); }catch(_){} },400);
  });
});
</script></body></html>"""
    }

    internal suspend fun createLoopbackServer(preferredPort: Int = PREFERRED_LOOPBACK_PORT): HttpServer =
        withContext(Dispatchers.IO) {
            val loopback = InetAddress.getLoopbackAddress()
            if (preferredPort > 0) {
                repeat(2) { attempt ->
                    try {
                        return@withContext HttpServer.create(InetSocketAddress(loopback, preferredPort), 0)
                    } catch (_: java.net.BindException) {
                        if (attempt == 0) delay(100L)
                    }
                }
            }
            HttpServer.create(InetSocketAddress(loopback, 0), 0)
        }

    private fun escape(text: String): String =
        text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

    internal const val MAX_MANIFEST_FILES = 20
    private const val FALLBACK_LENGTH_SEC = 3
    internal const val MANIFEST_MAX_AGE_MS = 24L * 60 * 60 * 1000
    internal const val PREFERRED_LOOPBACK_PORT = 47291
    private const val MONITOR_POLL_MS = 500L
    private const val FIRST_LOAD_TIMEOUT_MS = 15_000L
    private const val TAB_CLOSE_GRACE_MS = 3_000L
    private const val HEARTBEAT_TIMEOUT_MS = 12_000L
    private const val VERIFY_TIMEOUT_MS = 3 * 60_000L
}
