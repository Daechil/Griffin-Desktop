package com.music.bitchord.desktop

/** AWT tray adapter for Windows/macOS without pulling D-Bus or junixsocket dependencies. */
@Suppress("UNUSED_PARAMETER")
internal class DesktopStatusNotifierController(
    private val onActivate: () -> Unit,
    private val onPlayPause: () -> Unit,
) {
    fun setIcon(svg: ByteArray) {
        DesktopAwtTray.setIcon(renderTraySvg(svg, AWT_ICON_SIZE)?.toBufferedImage())
    }

    fun start() {
        DesktopAwtTray.start(onActivate)
    }

    fun stop() {
        DesktopAwtTray.stop()
    }

    fun update(title: String?, isPlaying: Boolean) {
        DesktopAwtTray.update(title, isPlaying)
    }

    private companion object {
        const val AWT_ICON_SIZE = 32
    }
}
