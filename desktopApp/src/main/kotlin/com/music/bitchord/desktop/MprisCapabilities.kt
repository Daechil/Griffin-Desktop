package com.music.bitchord.desktop

import com.music.bitchord.data.model.Song
import com.music.bitchord.data.model.durationMillis

/** Pure capability computation shared across all platforms (no D-Bus dependencies). */
internal data class MprisCapabilities(
    val canGoNext: Boolean,
    val canGoPrevious: Boolean,
    val canPlay: Boolean,
    val canPause: Boolean,
    val canSeek: Boolean,
) {
    fun asProperties(): Map<String, Any> = linkedMapOf(
        "CanGoNext" to canGoNext,
        "CanGoPrevious" to canGoPrevious,
        "CanPlay" to canPlay,
        "CanPause" to canPause,
        "CanSeek" to canSeek,
    )

    companion object {
        fun from(playback: DesktopPlaybackState): MprisCapabilities {
            val hasTrack = playback.song != null
            return MprisCapabilities(
                canGoNext = hasTrack,
                canGoPrevious = hasTrack,
                canPlay = hasTrack && playback.error == null,
                canPause = hasTrack,
                canSeek = hasTrack && durationMs(playback.song, playback.durationMs) > 0L,
            )
        }

        internal fun durationMs(song: Song?, knownDurationMs: Long): Long =
            knownDurationMs.takeIf { it > 0L } ?: song?.durationText.durationMillis()
    }
}

internal class MprisCapabilityTracker {
    private var published: MprisCapabilities? = null

    fun changed(playback: DesktopPlaybackState, force: Boolean = false): Map<String, Any> {
        val current = MprisCapabilities.from(playback)
        val previous = published?.asProperties()
        published = current
        return current.asProperties().filterTo(linkedMapOf()) { (name, value) ->
            force || previous?.get(name) != value
        }
    }
}
