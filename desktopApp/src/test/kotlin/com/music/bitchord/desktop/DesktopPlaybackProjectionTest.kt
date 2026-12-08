package com.music.bitchord.desktop

import com.music.bitchord.data.model.Song
import com.music.bitchord.data.settings.SmartAnalysis
import com.music.bitchord.data.settings.TrackAnalysisState
import com.music.bitchord.data.settings.TransitionWindow
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class DesktopPlaybackProjectionTest {

    private fun song(id: String) = Song(id, "Title $id", "Artist $id", null)

    @Test
    fun `250ms playhead ticks keep low-frequency projection equal`() {
        val base = DesktopPlaybackState(
            song = song("track-a"),
            isPlaying = true,
            volume = 0.75f,
            isLoading = false,
            positionMs = 1_000L,
            positionSampledAtNanos = 10_000L,
            seeks = 1,
            awaitingAudio = false,
            durationMs = 210_000L,
            streamFormat = DesktopStreamFormat(codec = "flac", sampleRateHz = 44_100, bitDepth = 16, channels = 2),
            streamSourceId = "tidal",
        )
        val ticked = base.copy(
            positionMs = 1_250L,
            positionSampledAtNanos = 260_000_000L,
            awaitingAudio = true,
        )

        assertEquals(base.toLowFrequencyProjection(), ticked.toLowFrequencyProjection())
    }

    @Test
    fun `distinctUntilChanged drops playhead ticks and emits on seek or track changes`() = runBlocking {
        val trackA = song("track-a")
        val trackB = song("track-b")
        val start = DesktopPlaybackState(
            song = trackA,
            isPlaying = true,
            positionMs = 0L,
            positionSampledAtNanos = 1L,
            seeks = 1,
            durationMs = 180_000L,
        )
        val states = listOf(
            start,
            start.copy(positionMs = 250L, positionSampledAtNanos = 250_000_001L),
            start.copy(positionMs = 500L, positionSampledAtNanos = 500_000_001L),
            start.copy(positionMs = 750L, positionSampledAtNanos = 750_000_001L),
            // User seeks: seeks increments -> must emit.
            start.copy(positionMs = 45_000L, positionSampledAtNanos = 900_000_001L, seeks = 2),
            start.copy(positionMs = 45_250L, positionSampledAtNanos = 1_150_000_001L, seeks = 2),
            // Track changes -> must emit.
            start.copy(song = trackB, positionMs = 0L, positionSampledAtNanos = 1_400_000_001L, seeks = 3),
        )

        val emitted = states.asFlow()
            .map(DesktopPlaybackState::toLowFrequencyProjection)
            .distinctUntilChanged()
            .toList()

        assertEquals(3, emitted.size)
        assertEquals(1, emitted[0].seeks)
        assertEquals("track-a", emitted[0].song?.videoId)
        assertEquals(2, emitted[1].seeks)
        assertEquals("track-a", emitted[1].song?.videoId)
        assertEquals(3, emitted[2].seeks)
        assertEquals("track-b", emitted[2].song?.videoId)
    }

    @Test
    fun `metadata changes produce distinct low-frequency projections`() {
        val base = DesktopPlaybackState(
            song = song("track-a"),
            isPlaying = true,
            volume = 0.8f,
            durationMs = 200_000L,
        )
        val baseProj = base.toLowFrequencyProjection()

        assertNotEquals(baseProj, base.copy(song = song("track-b")).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(isPlaying = false).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(isLoading = true).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(volume = 0.5f).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(seeks = 1).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(durationMs = 240_000L).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(error = "network").toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(streamFormat = DesktopStreamFormat(codec = "opus")).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(streamSourceId = "qobuz").toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(searchingBetter = true).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(mixing = true).toLowFrequencyProjection())
        assertNotEquals(baseProj, base.copy(transitionWindow = TransitionWindow(0.8f, 0.95f)).toLowFrequencyProjection())
        assertNotEquals(
            baseProj,
            base.copy(smartAnalysis = SmartAnalysis(current = TrackAnalysisState.ANALYSED)).toLowFrequencyProjection(),
        )
    }

    @Test
    fun `track position memory preserves departing track position after next track starts`() {
        val memory = TrackPositionMemory()
        memory.record("track-a", 15_000L)
        memory.record("track-a", 125_400L)

        // Next track has already started and reset the engine snapshot to 0ms.
        memory.record("track-b", 0L)
        val liveNext = DesktopPlaybackState(song = song("track-b"), positionMs = 0L)

        assertEquals(125L, memory.lastPositionSecondsFor("track-a", liveNext))
    }

    @Test
    fun `track position memory uses live snapshot when disposing active track`() {
        val memory = TrackPositionMemory()
        memory.record("track-a", 10_000L)
        val liveSame = DesktopPlaybackState(song = song("track-a"), positionMs = 42_900L)

        assertEquals(42L, memory.lastPositionSecondsFor("track-a", liveSame))
        assertEquals(0L, memory.lastPositionSecondsFor(null, liveSame))
    }

    @Test
    fun `track position memory reflects backward seek before track switch`() {
        val memory = TrackPositionMemory()
        memory.record("track-a", 95_000L)
        memory.record("track-a", 22_000L)
        val liveNext = DesktopPlaybackState(song = song("track-b"), positionMs = 0L)

        assertEquals(22L, memory.lastPositionSecondsFor("track-a", liveNext))
    }

    @Test
    fun `audio output row mapper updates localized default label and active selection`() {
        val devices = listOf(
            DesktopAudioDevice("dev-1", "USB DAC", "USB"),
            DesktopAudioDevice("dev-2", "Bluetooth Headphones", "BT"),
        )

        val englishDefault = buildAudioOutputDevices(
            selected = DesktopAudioDevices.SYSTEM_DEFAULT,
            devices = devices,
            systemDefaultLabel = "System default",
        )
        assertEquals(3, englishDefault.size)
        assertEquals("System default", englishDefault[0].name)
        assertTrue(englishDefault[0].isActive)
        assertFalse(englishDefault[1].isActive)
        assertFalse(englishDefault[2].isActive)

        val koreanSelected = buildAudioOutputDevices(
            selected = "dev-2",
            devices = devices,
            systemDefaultLabel = "시스템 기본값",
        )
        assertEquals("시스템 기본값", koreanSelected[0].name)
        assertFalse(koreanSelected[0].isActive)
        assertFalse(koreanSelected[1].isActive)
        assertTrue(koreanSelected[2].isActive)
        assertEquals(2, koreanSelected[2].id)
    }
}
