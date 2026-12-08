package com.music.bitchord.desktop

import com.music.bitchord.data.model.Song
import com.music.bitchord.data.sources.TrackMatcher

/**
 * Cross-catalogue matching for source fallback: the shared [TrackMatcher], taking queue rows, and
 * never a row crediting somebody else.
 */
internal object DesktopTrackMatcher {

    fun best(candidates: List<Song>, target: Song): Song? = ranked(candidates, target).firstOrNull()

    /** Every candidate that is the same recording, most confident first. */
    fun ranked(candidates: List<Song>, target: Song): List<Song> {
        val wanted = TrackMatcher.targetOf(target).let { if (isUnnamed(it.artist)) it.copy(artist = "") else it }
        // The shared matcher lets an exact runtime stand in for a shared credit; this one never has.
        return TrackMatcher.ranked(candidates, wanted).filter {
            wanted.artist.isBlank() || isUnnamed(it.artist) || TrackMatcher.sharesArtist(wanted.artist, it.artist)
        }
    }

    /** Whether two rows agree on runtime to within [seconds]. */
    fun withinSeconds(candidate: Song, target: Song, seconds: Int): Boolean =
        TrackMatcher.withinSeconds(candidate, TrackMatcher.targetOf(target), seconds)

    /** What to ask a catalogue for, in the order to ask it. */
    fun queries(target: Song): List<String> = TrackMatcher.queries(TrackMatcher.targetOf(target))

    /** The title with the packaging taken off, version markers kept. */
    internal fun searchableTitle(title: String, artist: String = ""): String =
        TrackMatcher.searchableTitle(title, artist)

    /** The first credited artist — who a catalogue is most likely to file the track under. */
    internal fun primaryArtist(artist: String): String = TrackMatcher.primaryArtist(artist)

    private fun isUnnamed(artist: String): Boolean = artist.trim().lowercase() in UNNAMED_ARTISTS

    private val UNNAMED_ARTISTS = setOf("", "unknown", "unknown artist", "unknown artist(s)")
}
