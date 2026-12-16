package com.music.bitchord.desktop

import com.music.bitchord.data.model.SearchFilter
import com.music.bitchord.data.model.SearchResult
import com.music.bitchord.data.model.Song
import com.music.bitchord.data.runCatchingCancellable
import com.music.bitchord.data.sources.TrackMatcher
import com.music.bitchord.data.sources.TrackMatcher.ScoredMatch
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull

/** What playback got to start with, and what is still being looked for. */
internal class DesktopLiveResolution(
    val stream: DesktopStream,
    /**
     * The substitution search that had not finished when sound started, or null when nothing is
     * outstanding.
     */
    val pendingSubstitute: Deferred<DesktopStream?>? = null,
)

internal data class DesktopSourceDescriptor(
    val id: String,
    val name: String,
    val detail: String,
    val kind: DesktopSourceKind,
    val configured: Boolean,
    val enabled: Boolean,
    val supportsLossless: Boolean,
    /** Enabled, but the ceiling in force will not let it answer a stream. */
    val skippedByQuality: Boolean = false,
)

/** Desktop counterpart of Android's SourceRegistry. */
internal object DesktopSourceRegistry {
    private interface SourceAdapter {
        val config: DesktopSourceConfig
        val descriptor: DesktopSourceDescriptor
        suspend fun resolve(song: Song, quality: String?): Result<DesktopStream?>
        /** [resolve] for a row this source owns, played as itself rather than as a match. */
        suspend fun resolveOwned(song: Song, quality: String?): Result<DesktopStream?> = resolve(song, quality)
        /**
         * Every copy this source holds of [song], most confident first. [allowClaude] false on a
         * live-playback path: Claude's name answer can take a minute and a half.
         */
        suspend fun matches(song: Song, allowClaude: Boolean = true): List<ScoredMatch> = emptyList()

        suspend fun match(song: Song, allowClaude: Boolean = true): Song? = matches(song, allowClaude).firstOrNull()?.song
        fun owns(song: Song): Boolean = false
    }

    private class AddonAdapter(
        override val config: DesktopSourceConfig,
    ) : SourceAdapter {
        override val descriptor: DesktopSourceDescriptor
            get() = config.descriptor()

        override fun owns(song: Song): Boolean =
            DesktopAddonSource.parseTrack(song.videoId)?.sourceId == config.id

        override suspend fun resolve(song: Song, quality: String?): Result<DesktopStream?> =
            DesktopAddonSource.stream(config, song, quality)

        override suspend fun resolveOwned(song: Song, quality: String?): Result<DesktopStream?> =
            DesktopAddonSource.stream(config, song, quality, picked = true)

        override suspend fun matches(song: Song, allowClaude: Boolean): List<ScoredMatch> =
            scored(DesktopAddonSource.matches(config, song), song)
    }

    private class ModuleAdapter(
        override val config: DesktopSourceConfig,
    ) : SourceAdapter {
        override val descriptor: DesktopSourceDescriptor
            get() = config.descriptor()

        override fun owns(song: Song): Boolean =
            DesktopModuleSource.parseTrack(song.videoId)?.let { ref ->
                ref.sourceId == null || ref.sourceId == config.id
            } == true

        override suspend fun resolve(song: Song, quality: String?): Result<DesktopStream?> =
            DesktopModuleSource.stream(config, song, quality)

        override suspend fun matches(song: Song, allowClaude: Boolean): List<ScoredMatch> =
            scored(DesktopModuleSource.matches(config, song), song)
    }

    /** KO: Tidal and Qobuz, built in; see [DesktopLossless]. */
    private class LosslessAdapter(
        override val config: DesktopSourceConfig,
    ) : SourceAdapter {
        override val descriptor: DesktopSourceDescriptor
            get() = config.descriptor()

        override fun owns(song: Song): Boolean = DesktopLossless.owns(config.kind, song)

        override suspend fun resolve(song: Song, quality: String?): Result<DesktopStream?> =
            DesktopLossless.stream(config, song)

        override suspend fun matches(song: Song, allowClaude: Boolean): List<ScoredMatch> =
            DesktopLossless.matches(config.kind, song, allowClaude)
    }

    private class YouTubeAdapter(
        override val config: DesktopSourceConfig,
    ) : SourceAdapter {
        override val descriptor: DesktopSourceDescriptor
            get() = config.descriptor()

        override suspend fun resolve(song: Song, quality: String?): Result<DesktopStream?> =
            DesktopStreamClient.resolve(song, youtubeCeiling(quality)).map { it.copy(sourceId = config.id) }

        /** Allows an unavailable module stream to fall back by identity. */
        override suspend fun matches(song: Song, allowClaude: Boolean): List<ScoredMatch> =
            TrackMatcher.rankedScored(youTubeMatches(song), TrackMatcher.targetOf(song))
    }

    private fun scored(rows: List<Song>, target: Song): List<ScoredMatch> =
        TrackMatcher.rankedForSource(rows, TrackMatcher.targetOf(target))

    /** YouTube Music's copies of [song], most confident first, found by title and artist. */
    private suspend fun youTubeMatches(song: Song): List<Song> {
        if (song.title.isBlank() || song.isVideo) return emptyList()
        for (query in DesktopTrackMatcher.queries(song)) {
            val candidates = DesktopSearchClient.search(query, SearchFilter.SONGS)
                .getOrDefault(emptyList())
                .mapNotNull { (it as? SearchResult.Track)?.song }
            DesktopTrackMatcher.ranked(candidates, song).ifEmpty { null }?.let { return it }
        }
        return emptyList()
    }

    /**
     * The YouTube upload Automix measures [song] on: the row itself when it is one, else the best
     * YouTube Music match for an addon or module row. Android's
     * `TrackAnalyzer.analysisUriFor` does the same.
     */
    suspend fun youTubeIdentity(song: Song): Song? = when {
        hasYouTubeOriginal(song) -> song
        // A row picked from the Addons search is that addon's or nothing — no YouTube search and
        // Opus fetch behind it just to measure it. Left unmeasured, as in a party.
        DesktopAddonSource.parseTrack(song.videoId) != null -> null
        // A prefixed id no registered source claims (e.g. a removed provider's row) is not a YouTube id.
        DesktopModuleSource.parseTrack(song.videoId) == null && song.videoId.contains(':') -> null
        else -> youTubeMatches(song).firstOrNull()
    }

    /**
     * Whether resolving [song] could ask an addon for it — an addon's own row, or a YouTube row
     * with an addon ranked above YouTube to substitute it.
     *
     * Such a track is not read ahead: an addon is only asked for a stream once the track is about
     * to play, as on Android, whose read-ahead only warms sources that are
     * `worthPrefetching`.
     */
    fun mayServeFromAddon(song: Song): Boolean {
        val addons = playbackAdapters(null).filterIsInstance<AddonAdapter>()
        if (addons.isEmpty()) return false
        if (DesktopAddonSource.parseTrack(song.videoId) != null) return true
        return hasYouTubeOriginal(song) && !song.isVideo && !TrackMatcher.isUnnamed(song.artist) &&
            !DesktopOriginalVersion.isPinned(song.videoId)
    }

    private fun DesktopSourceConfig.descriptor() = DesktopSourceDescriptor(
        id = id,
        name = displayName,
        detail = if (kind.needsServer && baseUrl.isBlank()) DesktopStrings["d_setup_required", "Setup required"] else kind.detail,
        kind = kind,
        configured = isComplete,
        enabled = enabled,
        supportsLossless = kind.supportsLossless,
        skippedByQuality = enabled && !DesktopPersistence().audioQuality().permits(kind),
    )

    private fun configs(): List<DesktopSourceConfig> = DesktopPersistence().sourceConfigs()

    /**
     * The sources a *stream* may come from: enabled, complete, and permitted by the ceiling in
     * force.
     */
    private fun playbackAdapters(quality: String?, forDownload: Boolean = false): List<SourceAdapter> {
        val ceiling = ceiling(quality)
        return adapters(forDownload).filter { ceiling.permits(it.config.kind) }
    }

    /**
     * For a download, minus any addon whose manifest says `allowDownloads: 0`, so the next source
     * in line serves the file.
     */
    private fun adapters(forDownload: Boolean = false): List<SourceAdapter> =
        configs()
            .inSourceOrder()
            .filter { it.enabled && it.isComplete }
            .filterNot { forDownload && it.kind == DesktopSourceKind.ADDON && !DesktopAddonSource.allowsDownloads(it) }
            .map { config ->
                when (config.kind) {
                    DesktopSourceKind.ADDON -> AddonAdapter(config)
                    DesktopSourceKind.CUSTOM_MODULE,
                    DesktopSourceKind.MODULE,
                    -> ModuleAdapter(config)
                    DesktopSourceKind.TIDAL, DesktopSourceKind.QOBUZ -> LosslessAdapter(config)
                    DesktopSourceKind.YOUTUBE -> YouTubeAdapter(config)
                }
            }

    fun descriptors(): List<DesktopSourceDescriptor> = configs()
        .inSourceOrder()
        .map { it.descriptor() }

    fun isEnabled(sourceId: String): Boolean = configs().firstOrNull { it.id == sourceId }?.enabled == true

    /** Searching is YouTube Music's job, and only YouTube Music's. */
    suspend fun search(query: String, filter: SearchFilter): Result<List<SearchResult>> =
        DesktopSearchClient.search(query, filter)

    suspend fun resolve(
        song: Song,
        quality: String?,
        excludedSourceId: String? = null,
        /** A download: addons that said `allowDownloads: 0` are left out, see [adapters]. */
        forDownload: Boolean = false,
    ): Result<DesktopStream> = runCatchingCancellable {
        val available = playbackAdapters(quality, forDownload)
        val moduleReference = DesktopModuleSource.parseTrack(song.videoId)
        val addonReference = DesktopAddonSource.parseTrack(song.videoId)
        val owned = when {
            addonReference != null -> available.firstOrNull { it.config.id == addonReference.sourceId }
            moduleReference?.sourceId != null -> available.firstOrNull { it.config.id == moduleReference.sourceId }
            moduleReference != null -> available.firstOrNull {
                it.config.kind == DesktopSourceKind.CUSTOM_MODULE || it.config.kind == DesktopSourceKind.MODULE
            }
            // KO: a Tidal/Qobuz row (a song saved from their catalogue).
            else -> available.firstOrNull { it is LosslessAdapter && it.owns(song) }
        }
        val losslessRow = owned is LosslessAdapter

        // A row from an addon that is out of the walk only for policy — a download from one whose
        // manifest says `allowDownloads: 0` — is looked up elsewhere, like any other track, rather
        // than refused the way a disabled source's row is.
        val heldBack = addonReference != null && owned == null &&
            configs().any { it.id == addonReference.sourceId && it.enabled && it.isComplete }
        if (!heldBack && (addonReference != null || moduleReference != null || losslessRow)) {
            if (owned == null) error("The source for this track is disabled or no longer configured")
            // This path has nothing to race.
            DesktopTrackLog.log(
                "resolving '${song.title}' — this row belongs to ${owned.descriptor.name}" +
                    ", asking at the ${(quality ?: DesktopPersistence().audioQuality().name).lowercase()} rung",
            )
            if (owned.config.id != excludedSourceId) {
                owned.resolveOwned(song, quality).getOrNull()
                    ?.takeIf { playableHere(owned, it) }
                    ?.let {
                        DesktopTrackLog.log(
                            "  ${owned.descriptor.name} served it at " +
                                it.format.summary.ifBlank { "an unstated format" },
                        )
                        return@runCatchingCancellable it
                    }
                DesktopTrackLog.log("  ${owned.descriptor.name} had no usable stream for it")
            }
            // Android walks on to other active sources when the pinned source cannot produce a
            // stream.
            // Never YouTube under an addon's own row: its Opus is not the copy that was picked.
            val fallbacks = available.filter {
                it !== owned && it.config.id != excludedSourceId &&
                    !(addonReference != null && it.config.kind == DesktopSourceKind.YOUTUBE)
            }
            for (fallback in fallbacks) {
                if (fallback.config.kind != DesktopSourceKind.YOUTUBE && TrackMatcher.isUnnamed(song.artist)) continue
                val matched = fallback.match(song, allowClaude = forDownload) ?: continue
                fallback.resolve(matched, quality).getOrNull()
                    ?.takeIf { playableHere(fallback, it) }
                    ?.let {
                        DesktopTrackLog.log(
                            "  fell through to ${fallback.descriptor.name} at " +
                                it.format.summary.ifBlank { "an unstated format" },
                        )
                        return@runCatchingCancellable it
                    }
            }
            error("${owned.descriptor.name} did not return an audio stream")
        }

        // A normal YouTube row is offered to every higher-priority source first so a configured
        // FLAC/module copy is used when available.
        val substitutions = if (TrackMatcher.isUnnamed(song.artist)) emptyList() else available.filter {
            it.config.kind != DesktopSourceKind.YOUTUBE &&
                it.config.id != excludedSourceId &&
                !DesktopOriginalVersion.isPinned(song.videoId)
        }
        for (source in substitutions) {
            val matched = source.match(song, allowClaude = forDownload) ?: continue
            source.resolve(matched, quality).getOrNull()
                ?.takeIf { playableHere(source, it) }
                ?.let { return@runCatchingCancellable it }
        }
        val youtube = available.firstOrNull {
            it.config.kind == DesktopSourceKind.YOUTUBE && it.config.id != excludedSourceId
        }
            // YouTube is the non-removable fallback and is force-enabled on read.
            ?: error(
                if (excludedSourceId != null) {
                    "No other source has a copy of this track"
                } else {
                    "No enabled music source is configured"
                },
            )
        // A held-back addon row, or a prefixed id no source owns, means nothing to YouTube as an id.
        val target = if (!hasYouTubeOriginal(song)) youtube.match(song) ?: error("No other source has a copy of this track") else song
        youtube.resolve(target, quality).fold(
            onSuccess = { it ?: error("${youtube.descriptor.name} did not return an audio stream") },
            onFailure = { throw it },
        )
    }

    /**
     * Resolves a track for immediate playback, racing the sources ranked above YouTube against
     * YouTube itself.
     */
    suspend fun resolveLive(
        song: Song,
        quality: String?,
        excludedSourceId: String? = null,
    ): Result<DesktopLiveResolution> = runCatchingCancellable {
        val available = playbackAdapters(quality)
        val owned = available.any { it.owns(song) } ||
            DesktopModuleSource.parseTrack(song.videoId) != null ||
            // Not a YouTube id, so there is no YouTube leg to race: [resolve] searches for it instead.
            !hasYouTubeOriginal(song)
        if (owned || TrackMatcher.isUnnamed(song.artist)) {
            return@runCatchingCancellable DesktopLiveResolution(resolve(song, quality, excludedSourceId).getOrThrow())
        }

        val youtube = available.firstOrNull {
            it.config.kind == DesktopSourceKind.YOUTUBE && it.config.id != excludedSourceId
        }
        val higher = if (DesktopOriginalVersion.isPinned(song.videoId)) {
            // Sent back to YouTube's own upload by hand.
            DesktopTrackLog.log("'${song.title}' is pinned to YouTube's original by the listener")
            emptyList()
        } else {
            available.filter {
                it.config.kind != DesktopSourceKind.YOUTUBE && it.config.id != excludedSourceId
            }
        }
        // Nothing outranks YouTube, so there is no race to run — this is the plain resolve.
        if (higher.isEmpty() || youtube == null) {
            return@runCatchingCancellable DesktopLiveResolution(resolve(song, quality, excludedSourceId).getOrThrow())
        }

        // Both legs are parented to the registry's own scope rather than the caller's.
        DesktopTrackLog.log(
            "resolving '${song.title}' by '${song.artist}' — racing " +
                higher.joinToString { it.descriptor.name } + " against YouTube",
        )
        if (song.isVideo) {
            // A video upload is another recording, and can be another song altogether — the sources
            // are never asked to stand in for one.
            DesktopTrackLog.log("  this row is a video upload, so no source will be asked to match it")
        } else {
            DesktopTrackLog.log(
                "  asking for: " + DesktopTrackMatcher.queries(song).joinToString(" | ").ifBlank { "(nothing)" },
            )
        }
        var quickMatch: ScoredMatch? = null
        raceLive(
            lookupBlock = {
                firstSubstitute(higher, song, quality)?.also { quickMatch = it.match }?.stream
            },
            fallbackBlock = { youtube.resolve(song, quality).getOrNull() },
            onQuickWin = { quick ->
                DesktopTrackLog.log(
                    "substituted: '${song.title}' served by ${sourceNameFor(quick)} over YouTube" +
                        " at ${quick.format.summary.ifBlank { "an unstated format" }}",
                )
                // Winning the race is not the same as being the best copy.
                betterThan(quick, higher, song, quality, quickMatch)
            },
            onYoutubeStartedWithPending = {
                DesktopTrackLog.log("'${song.title}' started on YouTube while the other sources keep looking")
            },
        )
    }

    /**
     * Races [lookupBlock] against [fallbackBlock] on [raceScope], ensuring both legs are cancelled
     * if the caller cancels or fails, and [fallback] is cancelled when [lookup] wins.
     */
    internal suspend fun raceLive(
        raceScope: CoroutineScope = scope,
        lookupBlock: suspend () -> DesktopStream?,
        fallbackBlock: suspend () -> DesktopStream?,
        onQuickWin: (DesktopStream) -> Deferred<DesktopStream?>? = { null },
        onYoutubeStartedWithPending: () -> Unit = {},
    ): DesktopLiveResolution {
        val lookup = raceScope.async { lookupBlock() }
        val fallback = raceScope.async { fallbackBlock() }
        var handedOffLookup = false
        try {
            val quick: DesktopStream? = select {
                lookup.onAwait { it }
                // A YouTube leg that finished without a URL has not won anything.
                fallback.onAwait { stream -> if (stream != null) null else lookup.await() }
            }

            if (quick != null) {
                fallback.cancel()
                return DesktopLiveResolution(quick, onQuickWin(quick))
            }

            val youtubeStream = fallback.await()
                ?: lookup.await()
                ?: error("No enabled music source could play this track")
            // Still running means it lost the race rather than ran out of answers.
            val pending = lookup.takeIf { it.isActive }
            if (pending != null) {
                handedOffLookup = true
                onYoutubeStartedWithPending()
            }
            return DesktopLiveResolution(youtubeStream, pending)
        } catch (cancelled: CancellationException) {
            lookup.cancel(cancelled)
            fallback.cancel(cancelled)
            throw cancelled
        } finally {
            fallback.cancel()
            if (!handedOffLookup) lookup.cancel()
        }
    }

    /**
     * A patient second look for a copy that beats the one now playing, or null when nothing could.
     */
    private fun betterThan(
        playing: DesktopStream,
        candidates: List<SourceAdapter>,
        song: Song,
        quality: String?,
        playingMatch: ScoredMatch?,
    ): Deferred<DesktopStream?>? {
        if (playing.format.isLossless) return null
        val winnerRank = configs().firstOrNull { it.id == playing.sourceId }?.kind?.rank
            ?: DesktopSourceKind.YOUTUBE.rank
        val better = candidates.filter { it.config.kind.rank < winnerRank }
        if (better.isEmpty()) return null
        DesktopTrackLog.log(
            "still looking for a better copy of '${song.title}' from " +
                better.joinToString { it.descriptor.name },
        )
        // The registry's own scope, like both legs of the race above: this outlives the call that
        // started it by design.
        return scope.async {
            firstSubstitute(better, song, quality, waitForAll = true)?.takeIf {
                playingMatch == null || TrackMatcher.confidence.compare(it.match, playingMatch) < 0 ||
                    it.match.canCompareQualityWith(playingMatch)
            }?.stream
        }
    }

    internal data class MatchedStream(val match: ScoredMatch, val stream: DesktopStream)

    internal fun bestAvailable(answers: List<MatchedStream>): MatchedStream? {
        val top = answers.map { it.match }.minWithOrNull(TrackMatcher.confidence) ?: return null
        return answers.filter { it.match.canCompareQualityWith(top) }.reduce { best, next ->
            if (betterOf(best.stream, next.stream) === next.stream) next else best
        }
    }

    /** Live playback compares ready answers only. Upgrades can wait for every source. */
    private suspend fun firstSubstitute(
        sources: List<SourceAdapter>,
        song: Song,
        quality: String?,
        waitForAll: Boolean = false,
    ): MatchedStream? = coroutineScope {
        val running = sources.map { source -> async { openBest(source, song, quality, waitForAll) } }
        val pending = running.toMutableList()
        val answers = mutableMapOf<Deferred<MatchedStream?>, MatchedStream>()
        try {
            withTimeoutOrNull(if (waitForAll) UPGRADE_TIMEOUT_MS else SUBSTITUTE_TIMEOUT_MS) {
                while (pending.isNotEmpty()) {
                    val first = select<Deferred<MatchedStream?>> {
                        pending.forEach { candidate -> candidate.onAwait { candidate } }
                    }
                    val ready = pending.filter { it === first || it.isCompleted }
                    pending.removeAll(ready.toSet())
                    for (done in ready) done.await()?.let { answers[done] = it }
                    if (!waitForAll && answers.isNotEmpty()) break
                }
            }
            bestAvailable(running.mapNotNull { answers[it] })
        } finally {
            pending.forEach { it.cancel() }
        }
    }

    /** Whether a copy found after the fact is worth interrupting playback for. */
    internal fun worthSwapping(candidate: DesktopStreamFormat, playing: DesktopStreamFormat?): Boolean {
        if (candidate.isLossless) return true
        val gain = (candidate.kbps ?: return false) - (playing?.kbps ?: return false)
        return gain >= UPGRADE_MIN_GAIN_KBPS
    }

    /**
     * A second look, asked from scratch once the first one has settled for nothing better.
     *
     * The live race deliberately takes the first copy that beats YouTube, so a slower lossless
     * source can still be searching when a lossy one wins — and a source that answered HTTP 502
     * that minute may well answer properly now. Mirrors Android's `SourceResolver.upgradeFor`.
     */
    suspend fun upgradeFor(
        song: Song,
        playing: DesktopStream?,
        quality: String? = null,
    ): DesktopStream? {
        if (TrackMatcher.isUnnamed(song.artist)) return null
        // This is an explicit second look. Empty catalogue answers and failed/expired stream URLs
        // from the first pass must not make the retry a cache hit.
        DesktopAddonSource.clearCompletedTrackCalls()
        val playingRank = configs().firstOrNull { it.id == playing?.sourceId }?.kind?.rank
            ?: DesktopSourceKind.YOUTUBE.rank
        val better = playbackAdapters(quality).filter {
            it.config.kind != DesktopSourceKind.YOUTUBE && it.config.kind.rank < playingRank
        }
        if (better.isEmpty()) return null
        DesktopTrackLog.log(
            "asking ${better.joinToString { it.descriptor.name }} again for a better copy of " +
                "'${song.title}'",
        )
        return firstSubstitute(better, song, quality, waitForAll = true)?.stream
    }

    /**
     * The best copy [source] can actually serve for [song], or null when it has none.
     *
     * More than one row is opened, because a catalogue that holds a track can still fail on the
     * particular row matched first — and rows advertising the tier being asked for go first.
     */
    private suspend fun openBest(
        source: SourceAdapter,
        song: Song,
        quality: String?,
        compareRows: Boolean,
    ): MatchedStream? {
        // Live playback and its upgrade race: no Claude wait.
        val matches = source.matches(song, allowClaude = false)
        if (matches.isEmpty()) {
            // A leg cancelled by a sibling winning the race has not missed anything.
            if (currentCoroutineContext().isActive) {
                DesktopTrackLog.log("${source.descriptor.name} has no copy of '${song.title}'")
            }
            return null
        }
        val wantsLossless = ceiling(quality) == DesktopAudioQuality.LOSSLESS
        val ordered = preferredScored(matches, song, wantsLossless)
        val top = ordered.minWithOrNull(TrackMatcher.confidence) ?: return null
        val answers = mutableListOf<MatchedStream>()
        for (row in ordered.take(STREAM_ATTEMPTS)) {
            if (answers.isNotEmpty() && !row.canCompareQualityWith(top)) break
            val match = row.song
            val stream = source.resolve(match, quality).getOrNull() ?: continue
            if (!playableHere(source, stream)) continue
            val served = stream.format
            answers += MatchedStream(row, stream)
            if (!wantsLossless || served.isLossless || served.isDolbyAtmos) {
                DesktopTrackLog.log(
                    "${source.descriptor.name} matched '${match.title}' by '${match.artist}'" +
                        " → ${served.summary.ifBlank { "an unstated format" }}",
                )
                if (!compareRows || !wantsLossless || served.isDolbyAtmos) break
                continue
            }
            DesktopTrackLog.log(
                "${source.descriptor.name} offered ${served.summary.ifBlank { "an unstated format" }}" +
                    " for '${match.title}'; looking further",
            )
        }
        if (answers.isEmpty() && currentCoroutineContext().isActive) {
            DesktopTrackLog.log("${source.descriptor.name} matched '${song.title}' but returned no stream")
        }
        return bestAvailable(answers)
    }

    internal fun preferred(matches: List<Song>, target: Song, wantsLossless: Boolean): List<Song> =
        preferredScored(scored(matches, target), target, wantsLossless).map { it.song }

    private fun preferredScored(
        matches: List<ScoredMatch>,
        target: Song,
        wantsLossless: Boolean,
    ): List<ScoredMatch> {
        val eligible = TrackMatcher.eligibleRows(matches, TrackMatcher.targetOf(target), SAME_RECORDING_SEC)
        if (!wantsLossless) return eligible
        return TrackMatcher.preferredRows(eligible) {
            when {
                it.sourceQuality != DesktopModuleSource.LOSSLESS -> 0
                it.sourceHiRes -> 2
                else -> 1
            }
        }
    }

    /** Which of two renditions of the same recording is the better one. */
    private fun betterOf(current: DesktopStream?, candidate: DesktopStream): DesktopStream {
        val held = current ?: return candidate
        val a = candidate.format
        val b = held.format
        if (a.isLossless != b.isLossless) return if (a.isLossless) candidate else held
        if (a.isLossless) {
            val depth = (a.bitDepth ?: 0).compareTo(b.bitDepth ?: 0)
            if (depth != 0) return if (depth > 0) candidate else held
            val rate = (a.sampleRateHz ?: 0).compareTo(b.sampleRateHz ?: 0)
            if (rate != 0) return if (rate > 0) candidate else held
        }
        if (a.isDolbyAtmos != b.isDolbyAtmos) return if (a.isDolbyAtmos) candidate else held
        return if ((a.kbps ?: 0) > (b.kbps ?: 0)) candidate else held
    }

    private fun playableHere(source: SourceAdapter, stream: DesktopStream): Boolean {
        if (stream.isDolbyAtmos && !DesktopCodecs.supportsDolbyAtmos) {
            DesktopTrackLog.log(
                "${source.descriptor.name} offered a Dolby Atmos rendition, " +
                    "which this build has no E-AC-3 decoder for",
            )
            return false
        }
        if (stream.isDolbyAtmos && !DesktopAddonSettings.dolbyAtmosEnabled) {
            DesktopTrackLog.log(
                "${source.descriptor.name} offered a Dolby Atmos rendition, which is switched off",
            )
            return false
        }
        return true
    }

    /** Whether this row has a YouTube upload behind it to go back to. */
    fun hasYouTubeOriginal(song: Song): Boolean =
        DesktopAddonSource.parseTrack(song.videoId) == null &&
            DesktopModuleSource.parseTrack(song.videoId) == null &&
            song.videoId.isNotBlank() &&
            // YouTube ids never carry a colon; any other prefixed id is some other catalogue's.
            !song.videoId.contains(':')

    /** The configured source a stream came from, for a log line. */
    internal fun sourceNameFor(stream: DesktopStream): String =
        configs().firstOrNull { it.id == stream.sourceId }?.displayName ?: "a configured source"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** How long the live path waits on the sources before starting on whatever YouTube has. */
    private const val SUBSTITUTE_TIMEOUT_MS = 20_000L

    /**
     * The patient second look's budget. Longer than the race's, because nobody is waiting on the
     * first note by then and a cold addon routinely needs more than one call to settle.
     */
    private const val UPGRADE_TIMEOUT_MS = 90_000L

    /** How many matched rows are opened before a source is written off. */
    private const val STREAM_ATTEMPTS = 3

    /** The runtime agreement that says two rows are the same recording. */
    private const val SAME_RECORDING_SEC = 2

    /** The smallest bitrate gain worth a break in the audio for. */
    private const val UPGRADE_MIN_GAIN_KBPS = 96

    /** The ceiling a call is made under: an explicit override, else the stored rung. */
    internal fun ceiling(qualityOverride: String?): DesktopAudioQuality =
        qualityOverride?.let { override ->
            DesktopAudioQuality.entries.firstOrNull { it.name.equals(override, ignoreCase = true) }
        } ?: DesktopPersistence().audioQuality()

    private fun youtubeCeiling(qualityOverride: String?): Int = ceiling(qualityOverride).maxKbps
}

/** Compatibility facade delegating desktop music source calls to [DesktopSourceRegistry]. */
internal object DesktopMusicSources {
    suspend fun search(query: String, filter: SearchFilter): Result<List<SearchResult>> =
        DesktopSourceRegistry.search(query, filter)

    suspend fun resolve(
        song: Song,
        qualityOverride: String? = null,
        excludedSourceId: String? = null,
        forDownload: Boolean = false,
    ): Result<DesktopStream> = DesktopSourceRegistry.resolve(song, qualityOverride, excludedSourceId, forDownload)

    /** As [resolve], but for playback: races the sources and reports what is still running. */
    suspend fun resolveLive(
        song: Song,
        qualityOverride: String? = null,
        excludedSourceId: String? = null,
    ): Result<DesktopLiveResolution> =
        DesktopSourceRegistry.resolveLive(song, qualityOverride, excludedSourceId)

    /** A second look, asked from scratch once the first one settled for nothing better. */
    suspend fun upgradeFor(song: Song, playing: DesktopStream?): DesktopStream? =
        DesktopSourceRegistry.upgradeFor(song, playing)

    /** The quality rung in force. */
    fun ceiling(qualityOverride: String? = null): DesktopAudioQuality =
        DesktopSourceRegistry.ceiling(qualityOverride)

    fun worthSwapping(candidate: DesktopStreamFormat, playing: DesktopStreamFormat?): Boolean =
        DesktopSourceRegistry.worthSwapping(candidate, playing)

    fun sourceNameFor(stream: DesktopStream): String = DesktopSourceRegistry.sourceNameFor(stream)

    fun hasYouTubeOriginal(song: Song): Boolean = DesktopSourceRegistry.hasYouTubeOriginal(song)

    fun mayServeFromAddon(song: Song): Boolean = DesktopSourceRegistry.mayServeFromAddon(song)
}
