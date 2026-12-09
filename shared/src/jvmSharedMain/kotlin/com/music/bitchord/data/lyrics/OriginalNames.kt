package com.music.bitchord.data.lyrics

import com.music.bitchord.data.Http
import com.music.bitchord.data.innertube.Innertube
import com.music.bitchord.data.innertube.InnertubeParser
import com.music.bitchord.data.model.SearchFilter
import com.music.bitchord.data.model.SearchResult
import com.music.bitchord.data.sources.TrackMatcher
import java.io.File
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response

/**
 * A song's name in its own language, for when its Hangul name finds no lyrics.
 *
 * A Korean cover of a Japanese song is uploaded as "나나호시 관현악단 - 발묘",
 * and every lyrics catalogue files that song as "ナナホシ管弦楽団 - 抜錨". So
 * when the Hangul name comes back empty everywhere, [LyricsRepository] asks
 * here for the original and searches again under it:
 *
 *  1. [fromYouTubeMusic] — an anonymous YouTube Music song search for the
 *     Hangul name, which usually lists the original release first. Free.
 *  2. [fromClaude] — only when that turns up nothing usable, and only with a
 *     Claude key set. Costs a request, so it is made once per song.
 *
 * Both answers — including "there is no foreign original" — are kept on disk,
 * so a song pays for each of these once, not once per play.
 *
 * The lossless sources ask too, through [forCrossCatalogue]: their catalogues
 * file a Korean song under its English name.
 */
object OriginalNames {

    data class Name(val title: String, val artist: String)

    /** Whether a name is worth looking up in another language at all. */
    fun worthTrying(title: String, artist: String): Boolean = hasHangul(title) || hasHangul(artist)

    /**
     * The original release's name as YouTube Music lists it, or null when the
     * search finds the song under its Korean name (it *is* Korean) or nothing
     * that fits. A search that failed outright is not remembered.
     */
    suspend fun fromYouTubeMusic(title: String, artist: String, durationMs: Long): Name? {
        val key = key(title, artist)
        return once("yt\u0000$key") {
            entry(key)?.takeIf { it.youtubeChecked }?.let { return@once it.youtube() }
            val found = try {
                searchYouTubeMusic(title, artist, durationMs)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return@once null
            }
            update(key) { it.copy(youtubeChecked = true, youtubeTitle = found?.title, youtubeArtist = found?.artist) }
            found
        }
    }

    /** Claude's answer for the original's name; null when it has none or isn't set up. */
    /** When asking Claude for a song's name last failed, by key; not asked again for a day. */
    private val claudeFailedAt = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private const val CLAUDE_RETRY_MS = 24L * 60L * 60L * 1000L

    suspend fun fromClaude(title: String, artist: String): Name? {
        val key = key(title, artist)
        return once("ai\u0000$key") { askClaude(key, title, artist) }
    }

    private suspend fun askClaude(key: String, title: String, artist: String): Name? {
        // An answer kept from before Korean songs' English names were asked for: a found
        // original stands; a "none" is asked once more, under the wider question.
        entry(key)?.takeIf { it.aiChecked && (it.aiTitle != null || it.aiVersion >= AI_VERSION) }?.let { return it.ai() }
        claudeFailedAt[key]?.let { at -> if (System.currentTimeMillis() - at < CLAUDE_RETRY_MS) return null }
        return when (val answer = LyricsTranslation.nativeName(title, artist)) {
            is LyricsTranslation.NativeNameResult.Found -> {
                val name = Name(answer.title, answer.artist)
                update(key) { it.copy(aiChecked = true, aiTitle = name.title, aiArtist = name.artist, aiVersion = AI_VERSION) }
                name
            }
            LyricsTranslation.NativeNameResult.NotForeign -> {
                update(key) { it.copy(aiChecked = true, aiTitle = null, aiArtist = null, aiVersion = AI_VERSION) }
                null
            }
            is LyricsTranslation.NativeNameResult.Unavailable -> {
                // Only a sent request whose answer won't change today is held off for a day:
                // one never sent (budget, cooldown, key) or a passing failure is asked again.
                if (!answer.retryLater) claudeFailedAt[key] = System.currentTimeMillis()
                null
            }
        }
    }

    private const val AI_VERSION = 2

    // ---- The same video, in English ---------------------------------------------

    /**
     * KO: whether [fromYouTubeMusicInEnglish] can tell anything new: the app asks YouTube
     * Music in another language than English, so names reach it in that language.
     */
    fun englishWorthTrying(videoId: String): Boolean =
        VIDEO_ID.matches(videoId) && !Innertube.currentLanguage.lowercase().startsWith("en")

    private val VIDEO_ID = Regex("[A-Za-z0-9_-]{11}")

    /**
     * KO: the playing video's own names as YouTube Music writes them in English — a Korean
     * phone is told "밤편지 · 아이유(IU)", while the lyrics catalogues file the song as
     * "Through the Night · IU". Asked by video id, so it is this very recording, not a search
     * that could land on another. Null when English says nothing new. Free; kept per video.
     */
    suspend fun fromYouTubeMusicInEnglish(videoId: String, title: String, artist: String): Name? {
        val key = "v\u0000$videoId"
        return once(key) {
            entry(key)?.takeIf { it.youtubeChecked }?.let { return@once it.youtube() }
            val song = try {
                InnertubeParser.parseWatchQueue(Innertube.next(videoId, language = "en"))
                    .firstOrNull { it.videoId == videoId }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return@once null
            }
            val found = song?.let { englishName(it.title, it.artist, title, artist) }
            update(key) { it.copy(youtubeChecked = true, youtubeTitle = found?.title, youtubeArtist = found?.artist) }
            found
        }
    }

    /**
     * The English names, tidied for a lyrics search: a Hangul aside in brackets goes
     * ("Through the Night (밤편지)" → "Through the Night"), the first artist is kept.
     * Null when they come to the names already tried.
     */
    internal fun englishName(foundTitle: String, foundArtist: String, title: String, artist: String): Name? {
        val tidyTitle = foundTitle
            .replace(BRACKET_ASIDE) { if (hasHangul(it.groupValues[1])) "" else it.value }
            .trim()
            .ifEmpty { foundTitle.trim() }
        // The first named artist, as written: TrackMatcher's own primary artist is lower-cased.
        val tidyArtist = foundArtist.split(ARTIST_JOINS).firstOrNull { it.isNotBlank() }?.trim() ?: foundArtist.trim()
        if (tidyTitle.isEmpty()) return null
        if (compact(tidyTitle) == compact(title) && compact(tidyArtist) == compact(artist)) return null
        return Name(tidyTitle, tidyArtist.ifEmpty { artist })
    }

    private val BRACKET_ASIDE = Regex("""\s*[(\[（【]([^)\]）】]*)[)\]）】]""")

    // (?!\w): "FTISLAND" and "Feather" are names, not a feat. credit.
    private val ARTIST_JOINS = Regex("""\s*(,|&|\bx\b|\bfeat\.?(?!\w)|\bft\.?(?!\w))\s*""", RegexOption.IGNORE_CASE)

    // ---- Apple Music (US) ---------------------------------------------------------

    /** How far an Apple Music row's length may stray and still be this recording. */
    private const val APPLE_DRIFT_SECONDS = 5

    /** The tighter bar for the one row taken without a shared artist (a romanised credit). */
    private const val APPLE_TOP_ROW_DRIFT_SECONDS = 2

    private val appleClient by lazy {
        Http.transportClient.newBuilder()
            .callTimeout(5, TimeUnit.SECONDS)
            .connectTimeout(3, TimeUnit.SECONDS)
            .build()
    }

    internal data class AppleCandidate(val title: String, val artist: String, val durationSec: Int?)

    /**
     * The song's names in Apple Music's US store, from the free iTunes search.
     * A miss made without a runtime is asked again once there is one; a request
     * that failed is not remembered.
     */
    suspend fun fromAppleMusicUs(title: String, artist: String, durationSec: Int?): Name? {
        // Takes are part of the key: a live version's names must not answer for the studio one.
        val key = "apple\u0000" + key(title, artist) + "\u0000" + takes(title, artist).joinToString(",")
        val seconds = durationSec?.takeIf { it > 0 }
        return once(key) {
            val kept = entry(key)
            if (kept?.appleTitle != null) return@once kept.apple()
            if (kept != null && kept.appleChecked && (kept.appleHadDuration || seconds == null)) return@once null
            val found = try {
                searchAppleMusic(title, artist, seconds)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return@once null
            }
            update(key) {
                it.copy(
                    appleChecked = true,
                    appleHadDuration = seconds != null,
                    appleTitle = found?.title,
                    appleArtist = found?.artist,
                )
            }
            found
        }
    }

    private suspend fun searchAppleMusic(title: String, artist: String, durationSec: Int?): Name? {
        val queryTitle = TrackMatcher.searchableTitle(title, artist)
        if (queryTitle.isBlank()) return null
        val queryArtist = TrackMatcher.primaryArtist(artist)
            .split('(', ')', '[', ']', ' ')
            .filter { it.isNotBlank() }
            .joinToString(" ")
        val withArtist = appleSearch("$queryTitle $queryArtist".trim())
        pickAppleMatch(withArtist, title, artist, durationSec, queriedWithArtist = true)?.let { return it }
        // The title alone needs a runtime and a Latin artist name to check the answer against.
        if (durationSec == null || !TrackMatcher.hasFilingLatin(TrackMatcher.normalize(artist))) return null
        return pickAppleMatch(appleSearch(queryTitle), title, artist, durationSec, queriedWithArtist = false)
    }

    private suspend fun appleSearch(query: String): List<AppleCandidate> {
        val url = "https://itunes.apple.com/search?term=${URLEncoder.encode(query, "UTF-8")}" +
            "&country=US&entity=song&limit=5"
        val body = appleClient.newCall(Request.Builder().url(url).build()).awaitBody()
        return json.parseToJsonElement(body).jsonObject.getValue("results").jsonArray.map { row ->
            val fields = row.jsonObject
            AppleCandidate(
                title = fields.text("trackName"),
                artist = fields.text("artistName"),
                durationSec = (fields["trackTimeMillis"] as? JsonPrimitive)?.longOrNull
                    ?.let { (it / 1000.0).roundToInt() },
            )
        }
    }

    private fun JsonObject.text(name: String): String = (this[name] as? JsonPrimitive)?.contentOrNull.orEmpty()

    /** Cancellable, so a lookup nobody is waiting for doesn't hold its caller for the timeout. */
    private suspend fun Call.awaitBody(): String = suspendCancellableCoroutine { continuation ->
        continuation.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (continuation.isActive) continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    val body = response.use {
                        if (!it.isSuccessful) throw IOException("iTunes HTTP ${it.code}")
                        it.body.string()
                    }
                    if (continuation.isActive) continuation.resume(body)
                } catch (e: IOException) {
                    if (continuation.isActive) continuation.resumeWithException(e)
                }
            }
        })
    }

    /**
     * Which of [candidates] is this recording: the same take, then the nearest
     * runtime. A title-only search also has to name the artist, and without a
     * runtime only an artist-qualified search is trusted.
     */
    internal fun pickAppleMatch(
        candidates: List<AppleCandidate>,
        title: String,
        artist: String,
        durationSec: Int?,
        queriedWithArtist: Boolean,
    ): Name? {
        val wanted = takes(title, artist)
        val wantedHangul = title.filter { hasHangul(it.toString()) }
        val sameSong = candidates.filter { candidate ->
            val hangul = candidate.title.filter { hasHangul(it.toString()) }
            candidate.title.isNotBlank() && candidate.artist.isNotBlank() &&
                takes(candidate.title, candidate.artist) == wanted &&
                // A Latin title has nothing to be translated from, so it has to agree.
                (hasHangul(title) || compact(candidate.title) == compact(title)) &&
                // A Hangul name the row does print has to be the one asked for.
                (hangul.isEmpty() || wantedHangul.isEmpty() || hangul in wantedHangul || wantedHangul in hangul)
        }
        val picked = if (durationSec != null && durationSec > 0) {
            sameSong
                .filter { TrackMatcher.sharesArtist(artist, it.artist) }
                .mapNotNull { row -> row.durationSec?.let { row to abs(it - durationSec) } }
                .filter { it.second <= APPLE_DRIFT_SECONDS }
                .minByOrNull { it.second }
                ?.first
                // A romanised artist shares no letters: only the top row of this take, and only
                // to within two seconds. A lower row or a looser length is another song.
                ?: candidates.firstOrNull { takes(it.title, it.artist) == wanted }?.takeIf { top ->
                    queriedWithArtist && worthTrying(title, artist) && top in sameSong &&
                        top.durationSec?.let { abs(it - durationSec) <= APPLE_TOP_ROW_DRIFT_SECONDS } == true
                }
        } else if (queriedWithArtist) {
            val latin = sameSong.filter { row ->
                englishName(row.title, row.artist, title, artist)?.let { !hasHangul(it.title) } == true
            }
            latin.firstOrNull { TrackMatcher.sharesArtist(artist, it.artist) }
                // A romanised artist shares no letters: only the top row of a Hangul title is taken.
                ?: candidates.firstOrNull()?.takeIf { hasHangul(title) && it in latin }
        } else {
            null
        }
        return picked
            ?.let { englishName(it.title, it.artist, title, artist) }
            ?.takeUnless { hasHangul(it.title) && hasHangul(it.artist) }
    }

    // ---- For other catalogues -----------------------------------------------------

    /**
     * Offers the song's other-language names to [onCandidate], cheapest source
     * first, each looked up only once the one before it was turned down.
     * Returns the name [onCandidate] accepted, or null.
     */
    suspend fun forCrossCatalogue(
        videoId: String?,
        title: String,
        artist: String,
        durationSec: Int?,
        allowClaude: Boolean = true,
        onCandidate: suspend (Name) -> Boolean,
    ): Name? {
        val stages = crossCatalogueStages(videoId, title, artist, durationSec, allowClaude)
        return firstAccepted(stages, takes(title, artist), onCandidate)
    }

    /**
     * The lookups [forCrossCatalogue] would make, in order. Search and Claude name the
     * *original* release, which for a cover is another recording, so they need a runtime
     * for the caller to check it against.
     */
    internal fun crossCatalogueStages(
        videoId: String?,
        title: String,
        artist: String,
        durationSec: Int?,
        allowClaude: Boolean = true,
    ): List<suspend () -> Name?> {
        val hangul = worthTrying(title, artist)
        val englishId = videoId?.takeIf { it.isNotBlank() && englishWorthTrying(it) }
        val stages = mutableListOf<suspend () -> Name?>()
        if (englishId != null) stages += suspend { fromYouTubeMusicInEnglish(englishId, title, artist) }
        if (hangul) {
            stages += suspend { fromAppleMusicUs(title, artist, durationSec) }
        }
        if (hangul && durationSec != null && durationSec > 0) {
            stages += suspend { fromYouTubeMusic(title, artist, durationSec * 1000L) }
            if (allowClaude && LyricsTranslation.claudeEnabled && LyricsTranslation.claudeKeyUsable) {
                stages += suspend { fromClaude(title, artist) }
            }
        }
        return stages
    }

    /** [forCrossCatalogue]'s walk: no repeats, and no name that turns the recording into another take. */
    internal suspend fun firstAccepted(
        stages: List<suspend () -> Name?>,
        wantedTakes: Set<String>,
        onCandidate: suspend (Name) -> Boolean,
    ): Name? {
        val tried = mutableSetOf<String>()
        for (stage in stages) {
            val name = try {
                stage()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            } ?: continue
            if (takes(name.title, name.artist) != wantedTakes) continue
            if (!tried.add(name.title.lowercase().trim() + "\u0000" + name.artist.lowercase().trim())) continue
            if (onCandidate(name)) return name
        }
        return null
    }

    /** The title's take markers, Korean spellings read as the English ones. */
    internal fun takes(title: String, artist: String): Set<String> =
        TrackMatcher.parseTitle(title, artist).versions.mapTo(mutableSetOf()) { KOREAN_TAKES[it] ?: it }

    private val KOREAN_TAKES = mapOf("커버" to "cover", "라이브" to "live", "리믹스" to "remix")

    // ---- YouTube Music ---------------------------------------------------------

    /** How far the original's length may stray from what is playing: covers run a little long or short. */
    private const val MAX_DRIFT_SECONDS = 15

    /**
     * Only the top of the list is trusted: a Hangul spelling YouTube Music has
     * no alias for still gets an answer, and further down that answer is
     * "other songs with similar words".
     */
    private const val TOP_ROWS = 2

    private suspend fun searchYouTubeMusic(title: String, artist: String, durationMs: Long): Name? {
        val response = Innertube.search("$title $artist", SearchFilter.SONGS.params)
        val songs = InnertubeParser.parseSearchPage(response, includeVideos = false).rows
            .filterIsInstance<SearchResult.Track>()
            .map { it.song }
            .take(TOP_ROWS)
        val seconds = (durationMs / 1000).toInt()
        for (song in songs) {
            if (hasHangul(song.title)) {
                // Listed under the Korean name itself: a Korean song (or its
                // Korean release), which the first search already covered.
                if (compact(song.title) == compact(title)) return null
                continue
            }
            // The length is the only check that works across scripts, so a row
            // without one is not taken on trust.
            val length = TrackMatcher.secondsOf(song.durationText) ?: continue
            if (seconds > 0 && abs(length - seconds) > MAX_DRIFT_SECONDS) continue
            val foundArtist = TrackMatcher.primaryArtist(song.artist).ifBlank { song.artist }.trim()
            val foundTitle = song.title.trim()
            if (foundTitle.isEmpty()) continue
            return Name(foundTitle, foundArtist.ifEmpty { artist })
        }
        return null
    }

    // ---- Remembered answers ------------------------------------------------------

    @Serializable
    private data class Entry(
        val youtubeChecked: Boolean = false,
        val youtubeTitle: String? = null,
        val youtubeArtist: String? = null,
        val aiChecked: Boolean = false,
        val aiTitle: String? = null,
        val aiArtist: String? = null,
        /** KO: 2 once Claude was also asked for a Korean song's English name (see [fromClaude]). */
        val aiVersion: Int = 1,
        val appleChecked: Boolean = false,
        val appleTitle: String? = null,
        val appleArtist: String? = null,
        /** Whether the Apple Music check had a runtime to measure against. */
        val appleHadDuration: Boolean = false,
    ) {
        fun youtube(): Name? = youtubeTitle?.let { Name(it, youtubeArtist.orEmpty()) }
        fun ai(): Name? = aiTitle?.let { Name(it, aiArtist.orEmpty()) }
        fun apple(): Name? = appleTitle?.let { Name(it, appleArtist.orEmpty()) }
    }

    @Serializable
    private data class Store(val entries: Map<String, Entry> = emptyMap())

    private const val FILE_NAME = "original_names_v1.json"
    private const val MAX_ENTRIES = 500

    private val json = Json { ignoreUnknownKeys = true }
    private val mutex = Mutex()

    /** Insertion-ordered, oldest first, so the trim drops the longest-unasked songs. */
    private var entries: LinkedHashMap<String, Entry>? = null

    private fun file(): File? = (LyricsTranslation.keepDir ?: LyricsTranslation.cacheDir)?.let { File(it, FILE_NAME) }

    private suspend fun loaded(): LinkedHashMap<String, Entry> {
        entries?.let { return it }
        val read = withContext(Dispatchers.IO) {
            runCatching {
                file()?.takeIf { it.isFile }?.readText()?.let { json.decodeFromString<Store>(it).entries }
            }.getOrNull()
        }
        return LinkedHashMap(read.orEmpty()).also { entries = it }
    }

    // shortcut: one small Mutex per song asked about is kept for the process's life; drop them if that ever shows.
    private val inFlight = ConcurrentHashMap<String, Mutex>()

    /** Runs [block] one caller at a time per [key], so two sources asking together pay once. */
    private suspend fun <T> once(key: String, block: suspend () -> T): T =
        inFlight.getOrPut(key) { Mutex() }.withLock { block() }

    private suspend fun entry(key: String): Entry? = mutex.withLock { loaded()[key] }

    private suspend fun update(key: String, change: (Entry) -> Entry): Unit = mutex.withLock {
        val map = loaded()
        val next = change(map.remove(key) ?: Entry())
        map[key] = next
        while (map.size > MAX_ENTRIES) map.remove(map.keys.first())
        val snapshot = Store(LinkedHashMap(map))
        // Written under the lock, so two answers landing together can't have
        // the older snapshot overwrite the newer one.
        withContext(Dispatchers.IO) {
            runCatching {
                val target = file() ?: return@runCatching
                target.parentFile?.mkdirs()
                val temporary = File(target.parentFile, "$FILE_NAME.tmp")
                temporary.writeText(json.encodeToString(Store.serializer(), snapshot))
                if (!temporary.renameTo(target)) {
                    temporary.copyTo(target, overwrite = true)
                    temporary.delete()
                }
            }
        }
        Unit
    }

    // ---- Pieces ---------------------------------------------------------------------

    private fun key(title: String, artist: String) = compact(title) + "\u0000" + compact(artist)

    /** Lower case, letters and digits only: "발묘 (Cover)" and "발묘" are one song. */
    private fun compact(text: String): String =
        text.replace(ANY_ASIDE, "")
            .lowercase()
            .filter { it.isLetterOrDigit() }
            .ifEmpty { text.lowercase().trim() }

    private val ANY_ASIDE = Regex("""[(\[（【].*?[)\]）】]""")

    internal fun hasHangul(text: String): Boolean = text.any {
        Character.UnicodeScript.of(it.code) == Character.UnicodeScript.HANGUL
    }
}
