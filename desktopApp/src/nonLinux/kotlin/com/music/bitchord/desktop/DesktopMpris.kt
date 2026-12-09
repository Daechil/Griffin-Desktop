package com.music.bitchord.desktop

/** No-op MPRIS controller for non-Linux targets (Windows integrates via SMTC). */
@Suppress("UNUSED_PARAMETER")
internal class DesktopMprisController(
    onPlay: () -> Unit,
    onPause: () -> Unit,
    onPlayPause: () -> Unit,
    onNext: () -> Unit,
    onPrevious: () -> Unit,
    onShuffleChanged: (Boolean) -> Unit,
    onLoopStatusChanged: (String) -> Unit,
    onRateChanged: (Double) -> Unit,
    onVolumeChanged: (Double) -> Unit,
    onSeek: (Long) -> Unit,
) {
    fun start() = Unit
    fun stop() = Unit
    fun update(
        playback: DesktopPlaybackState,
        shuffle: Boolean,
        loopStatus: String,
        rate: Double,
    ) = Unit
}
