package com.music.bitchord.data.sources.lossless

import com.music.bitchord.data.Http
import com.music.bitchord.data.TrackLog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okio.ByteString.Companion.encodeUtf8
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.SecureRandom
import java.time.Duration
import java.time.Instant
import java.time.format.DateTimeParseException
import java.util.concurrent.TimeUnit

/**
 * Where session records are kept. BitChordApplication points these at an
 * encrypted store at startup; until then nothing persists.
 */
object LosslessStore {
    @Volatile var read: (key: String) -> String? = { null }
    @Volatile var write: (key: String, value: String?) -> Unit = { _, _ -> }

    /**
     * Saves a DASH manifest the provider handed over as text and returns a URL
     * the player can open it from, or null when it can't be saved — the stream
     * is then passed over like any other unplayable one.
     */
    @Volatile var manifestFile: (name: String, mpd: String) -> String? = { _, _ -> null }
}

/** The broker wants its one-time browser check (a captcha) before it will answer. */
class VerificationRequired(val url: String = "") : Exception("Verification required")

class ZarzException(message: String) : Exception(message)

/**
 * A signed session with the `api.zarz.moe` broker the SpotiFLAC / Mornye Tidal
 * and Qobuz extensions stream through (LGPL-3.0, github.com/mornyeapp/Mornye —
 * `signed_session/`). Ported from GripS (Laya), where it is multiplatform; here
 * it runs on [Http.transportClient], the transport that never carries the
 * WebDAV credential.
 *
 * The handshake: `/bootstrap` either hands back a session or a challenge URL;
 * the challenge is a captcha page that redirects to [CALLBACK] carrying a
 * `grant`, which `/session/exchange` trades for a session id and secret. Every
 * call after that is HMAC-signed with a key that rolls every [WINDOW_SECONDS].
 * The broker scopes a session to [appVersion], so each provider holds its own.
 */
class ZarzSession(val appVersion: String, private val userAgent: () -> String) {

    @Serializable
    private data class Record(
        @SerialName("install_id") val installId: String = randomHex(16),
        @SerialName("session_id") val sessionId: String = "",
        @SerialName("session_secret") val sessionSecret: String = "",
        @SerialName("expires_at") val expiresAt: String = "",
    ) {
        fun expiry(): Instant? = expiresAt.takeIf { it.isNotBlank() }?.let {
            try { Instant.parse(it) } catch (_: DateTimeParseException) { null }
        }
        fun usable(now: Instant) =
            sessionId.isNotBlank() && sessionSecret.isNotBlank() && (expiry()?.let { now < it } ?: true)
        fun cleared() = copy(sessionId = "", sessionSecret = "", expiresAt = "")
    }

    private class Reply(val code: Int, val text: String)

    private val key = "zarz_session_" + appVersion.substringBefore('@')
    private val mutex = Mutex()
    @Volatile private var record: Record = LosslessStore.read(key)
        ?.let { runCatching { json.decodeFromString(Record.serializer(), it) }.getOrNull() }
        ?: Record()
    private val _verified = MutableStateFlow(record.usable(Instant.now()))

    /** Whether a usable session is held, for the Sources screen. */
    val verified: StateFlow<Boolean> get() = _verified

    private val _expiresAt = MutableStateFlow(record.expiry()?.takeIf { _verified.value }?.toEpochMilli())

    /**
     * When the session held ends, as the broker stated it (epoch ms), or null
     * when none is held or it states no end. Moves later when the session is
     * renewed, which happens by itself during its last hour of use.
     */
    val expiresAtMs: StateFlow<Long?> get() = _expiresAt

    private val _expired = MutableStateFlow(false)

    /** The last session ran out or was revoked (not [forget]); cleared once verified again or switched by hand. */
    val expired: StateFlow<Boolean> get() = _expired

    private val _lost = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    /**
     * Fires when a session the listener held is lost: past its end, or refused
     * by the broker. The app turns the source off and says so once. Not
     * replayed (an old loss must not be reported twice); a listener that starts
     * after one reads [expired] — see
     * [com.music.bitchord.data.sources.LosslessSource.lossesOf].
     */
    val lost: SharedFlow<Unit> get() = _lost

    /**
     * Reports a session that has passed its end as lost without waiting for the
     * next request: a capped quality never makes one, and the Sources screen
     * would go on saying "Verified" for a session that no longer works.
     */
    fun check() {
        if (!record.usable(Instant.now())) lose(record)
    }

    /**
     * Renews a session in its last hour (no captcha), then [check]s it. Called
     * by the expiry watcher, so a session is extended even when nothing streams
     * through it; requests alone would leave an idle one to run out.
     */
    suspend fun renewOrCheck() {
        refresh(onlyIfDue = true)
        check()
    }

    /**
     * Renews now, whatever time is left (an expiry reminder was tapped): the
     * new end (epoch ms), or null when there was no session to renew or the
     * broker refused, which leaves verifying again by hand.
     */
    suspend fun renewNow(): Long? {
        val renewed = refresh(onlyIfDue = false)
        check()
        return if (renewed) _expiresAt.value else null
    }

    /** Drops [stale] (if still the one held) and reports it lost. */
    private fun lose(stale: Record) {
        if (record != stale || stale.sessionId.isBlank()) return
        save(stale.cleared())
        _expired.value = true
        _lost.tryEmit(Unit)
    }

    /** Re-reads the store; the app calls this once [LosslessStore] is wired, in case it was read before. */
    fun reload() {
        record = LosslessStore.read(key)
            ?.let { runCatching { json.decodeFromString(Record.serializer(), it) }.getOrNull() }
            ?: record
        _verified.value = record.usable(Instant.now())
        _expiresAt.value = record.expiry()?.takeIf { _verified.value }?.toEpochMilli()
        if (!_verified.value) lose(record)
    }

    private fun save(next: Record) {
        record = next
        LosslessStore.write(key, json.encodeToString(Record.serializer(), next))
        _verified.value = next.usable(Instant.now())
        _expiresAt.value = next.expiry()?.takeIf { _verified.value }?.toEpochMilli()
        if (_verified.value) _expired.value = false
    }

    /** Drops the session by hand (the switch): no [lost] report, and no longer [expired]. */
    fun forget() {
        _expired.value = false
        save(record.cleared())
    }

    /**
     * The captcha page to show, or "" when the broker granted a session
     * outright. Bootstrap is unsigned; the `state` it carries is echoed back on
     * the callback and is not checked here — the grant is only ever read from a
     * page this app opened itself (the phone's WebView, or the desktop's own
     * loopback page).
     *
     * [callback] is where the page sends its grant. The phone catches the
     * default inside its WebView; the desktop passes a loopback URL, so the
     * check runs in the listener's own browser — as GripS's desktop and
     * Mornye-Python's desktop flow do, with `cb` replaced outright.
     */
    suspend fun verificationUrl(callback: String = CALLBACK): String = mutex.withLock {
        val response = send(
            "GET",
            "$BASE/bootstrap?app_version=${appVersion.urlEncoded()}&install_id=${record.installId}",
            null,
            emptyMap(),
        )
        if (response.code !in 200..299) throw ZarzException("Verification service returned HTTP ${response.code}")
        val body = parse(response)
        val session = body.str("session_id")
        if (session.isNotBlank() && body.str("session_secret").isNotBlank()) {
            save(record.copy(sessionId = session, sessionSecret = body.str("session_secret"), expiresAt = body.str("expires_at")))
            return ""
        }
        val url = body.str("auth_url").ifBlank { body.str("challenge_url") }.ifBlank {
            body.str("challenge_id").takeIf { it.isNotBlank() }?.let {
                "$BASE/challenge?id=${it.urlEncoded()}&cb=${"$CALLBACK?cb_version=v2grant".urlEncoded()}"
            }
        } ?: throw ZarzException("Verification service returned neither a session nor a challenge")
        if (callback == CALLBACK) return url
        withCallback(body.str("challenge_url").ifBlank { url }, callback)
    }

    /** Trades the grant from the captcha callback for a session. */
    suspend fun completeGrant(grant: String) = mutex.withLock {
        val body = buildJsonObject {
            put("grant", grant)
            put("install_id", record.installId)
            put("app_version", appVersion)
            put("platform", PLATFORM)
        }.toString()
        val response = send("POST", "$BASE/session/exchange", body, emptyMap())
        if (response.code !in 200..299) throw ZarzException("Verification was not accepted (HTTP ${response.code})")
        val fields = parse(response)
        if (fields.str("session_id").isBlank() || fields.str("session_secret").isBlank()) {
            throw ZarzException("Verification response held no session")
        }
        save(record.copy(sessionId = fields.str("session_id"), sessionSecret = fields.str("session_secret"), expiresAt = fields.str("expires_at")))
        TrackLog.d(TAG, "$appVersion: verified")
    }

    /**
     * A signed POST to [path] under [BASE]. Throws [VerificationRequired] when
     * the broker wants the captcha again — the session is dropped then, so the
     * Sources screen shows "Verify".
     */
    suspend fun post(path: String, body: JsonObject, headers: Map<String, String> = emptyMap()): JsonObject =
        call("POST", path, body.toString(), headers)

    /** A signed GET; [path] may carry a query, which (as in Mornye) is not part of the signature. */
    suspend fun get(path: String): JsonObject = call("GET", path, null, emptyMap())

    private suspend fun call(method: String, path: String, text: String?, headers: Map<String, String>): JsonObject {
        refresh(onlyIfDue = true)
        var providerRetries = 0
        while (true) {
            val current = record
            if (!current.usable(Instant.now())) {
                TrackLog.w(TAG, "$appVersion: session past its end (${current.expiresAt.ifBlank { "none held" }})")
                mutex.withLock { lose(current) }
                throw VerificationRequired()
            }
            val signed = signedHeaders(
                current, method, "/v2" + path.substringBefore('?'), text.orEmpty(),
                System.currentTimeMillis(), randomHex(12),
            )
            val response = send(method, BASE + path, text, signed + headers)
            val error = runCatching { parse(response) }.getOrNull()
            val code = error?.str("code")?.uppercase().orEmpty()
            val origin = error?.str("origin")?.lowercase().orEmpty()
            when {
                response.code in 200..299 -> return parse(response)
                response.code == 503 && origin == "provider" && code == "PROVIDER_UNAVAILABLE" && providerRetries < 2 -> {
                    providerRetries++
                    delay(PROVIDER_RETRY_MS)
                }
                (response.code == 401 && code == "SESSION_INVALID") || (response.code == 428 && code == "VERIFY_REQUIRED") -> {
                    val left = current.expiry()?.let { Duration.between(Instant.now(), it).toMinutes() }
                    TrackLog.w(
                        TAG,
                        "$appVersion: broker refused the session on ${path.substringBefore('?')}: HTTP ${response.code} $code" +
                            (error?.str("error")?.takeIf { it.isNotBlank() }?.let { " (${it.take(120)})" }.orEmpty()) +
                            ", ${left ?: "?"} min were left",
                    )
                    mutex.withLock { lose(current) }
                    throw VerificationRequired()
                }
                else -> throw ZarzException(
                    "HTTP ${response.code} for ${path.substringBefore('?')}" +
                        (error?.str("error")?.takeIf { it.isNotBlank() }?.let { ": $it" }.orEmpty()),
                )
            }
        }
    }

    /** Mornye refreshes within the last hour of a session's life; a failure leaves the old one in use. */
    private suspend fun refresh(onlyIfDue: Boolean): Boolean = mutex.withLock {
        val now = Instant.now()
        val expiry = record.expiry() ?: return@withLock false
        if (!record.usable(now) || (onlyIfDue && Duration.between(now, expiry) > Duration.ofHours(1))) return@withLock false
        val text = buildJsonObject { put("install_id", record.installId) }.toString()
        runCatching {
            val signed = signedHeaders(record, "POST", "/v2/session/refresh", text, now.toEpochMilli(), randomHex(12))
            val response = send("POST", "$BASE/session/refresh", text, signed)
            if (response.code in 200..299) {
                val fields = parse(response)
                save(
                    record.copy(
                        sessionId = fields.str("session_id").ifBlank { record.sessionId },
                        sessionSecret = fields.str("session_secret").ifBlank { record.sessionSecret },
                        expiresAt = fields.str("expires_at").ifBlank { record.expiresAt },
                    ),
                )
                TrackLog.d(TAG, "$appVersion: session renewed until ${record.expiresAt}")
                true
            } else {
                TrackLog.w(TAG, "$appVersion: session refresh returned HTTP ${response.code}")
                false
            }
        }.onFailure {
            // A cancelled caller is not a failed renewal: no warning, no false result to act on.
            if (it is CancellationException) throw it
            TrackLog.w(TAG, "$appVersion: session refresh failed: ${it.message}")
        }.getOrDefault(false)
    }

    private suspend fun send(method: String, url: String, body: String?, headers: Map<String, String>): Reply =
        withContext(Dispatchers.IO) {
            val request = Request.Builder().url(url).apply {
                header("Accept", "application/json")
                header("User-Agent", userAgent())
                headers.forEach { (name, value) -> header(name, value) }
                method(method, body?.toRequestBody(JSON_TYPE))
            }.build()
            client.newCall(request).execute().use { Reply(it.code, it.body.string()) }
        }

    private fun parse(response: Reply): JsonObject = json.parseToJsonElement(response.text).jsonObject

    private fun JsonObject.str(name: String): String =
        this[name]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }.orEmpty()

    private fun signedHeaders(record: Record, method: String, path: String, body: String, nowMs: Long, nonce: String): Map<String, String> =
        signedHeaders(record.sessionId, record.sessionSecret, appVersion, method, path, body, nowMs, nonce)

    companion object {
        const val BASE = "https://api.zarz.moe/v2"

        /** Where the captcha page sends its grant. Never opened by the OS: the WebView catches it. */
        const val CALLBACK = "mornye://session-grant"
        private const val SCHEME = "ZARZ-HMAC-V1"
        private const val PREFIX = "X-Zarz-"
        private const val PLATFORM = "extension"
        private const val WINDOW_SECONDS = 300L
        private const val CALL_TIMEOUT_SECONDS = 30L
        private const val PROVIDER_RETRY_MS = 1_500L
        private const val TAG = "BitChord"
        private val JSON_TYPE = "application/json".toMediaType()
        private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
        private val random = SecureRandom()

        /** The broker's own calls: no redirects to follow, and a ceiling on the whole call. */
        private val client: OkHttpClient by lazy {
            Http.transportClient.newBuilder()
                .followRedirects(false)
                .followSslRedirects(false)
                .callTimeout(CALL_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .build()
        }

        /** The `grant` on a captcha callback, or null when [url] is not one. */
        fun grantFrom(url: String): String? {
            if (!url.startsWith(CALLBACK)) return null
            return url.substringAfter('?', "").split('&')
                .firstOrNull { it.startsWith("grant=") }
                ?.removePrefix("grant=")
                ?.let { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrNull() }
                ?.takeIf { it.isNotBlank() }
        }

        /** Hex SHA-256, as the broker hashes ticket resources and bodies. */
        fun sha256Hex(text: String): String = text.encodeUtf8().sha256().hex()

        /** Ported from Mornye's `protocol::signed_headers`; pure so it can be checked against fixed inputs. */
        fun signedHeaders(
            sessionId: String,
            sessionSecret: String,
            appVersion: String,
            method: String,
            path: String,
            body: String,
            nowMs: Long,
            nonce: String,
        ): Map<String, String> {
            val iso = Instant.ofEpochMilli(nowMs).toString()
            val timestamp = iso.substringBefore('.').removeSuffix("Z") + "." + (nowMs % 1000).toString().padStart(3, '0') + "Z"
            val hash = sha256Hex(body)
            val window = (nowMs / 1000) / WINDOW_SECONDS
            val rolling = hmac(sessionSecret, "$window:$sessionId")
            val signing = listOf(SCHEME, method, path, "", hash, timestamp, nonce, sessionId, appVersion, PLATFORM).joinToString("\n")
            return mapOf(
                "Session" to sessionId,
                "Timestamp" to timestamp,
                "Nonce" to nonce,
                "Body-SHA256" to hash,
                "Signature" to hmac(rolling, signing),
                "App-Version" to appVersion,
                "Platform" to PLATFORM,
            ).mapKeys { PREFIX + it.key }
        }

        private fun hmac(key: String, message: String): String =
            message.encodeUtf8().hmacSha256(key.encodeUtf8()).base64Url().trimEnd('=')

        private fun randomHex(bytes: Int): String =
            ByteArray(bytes).also(random::nextBytes).joinToString("") { "%02x".format(it) }

        /** [page] with its `cb` parameter set to [callback]; [page] as it was when it is no URL. */
        internal fun withCallback(page: String, callback: String): String =
            page.toHttpUrlOrNull()?.newBuilder()?.setQueryParameter("cb", callback)?.build()?.toString() ?: page

        internal fun String.urlEncoded(): String = URLEncoder.encode(this, "UTF-8").replace("+", "%20")
    }
}
