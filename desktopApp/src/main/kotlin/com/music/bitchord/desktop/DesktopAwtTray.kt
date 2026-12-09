package com.music.bitchord.desktop

import java.awt.EventQueue
import java.awt.MouseInfo
import java.awt.Point
import java.awt.SystemTray
import java.awt.TrayIcon
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import javax.imageio.ImageIO
import javax.swing.SwingUtilities

/** The tray icon on the platforms that have no StatusNotifierItem. */
internal object DesktopAwtTray {

    private val lock = Any()
    private var icon: TrayIcon? = null
    private var image: BufferedImage? = null
    private var tooltip: String = APP_NAME

    /** Whether this platform has a tray AWT can reach. */
    fun isSupported(): Boolean = runCatching { SystemTray.isSupported() }.getOrDefault(false)

    /** The logo, rasterised. */
    fun setIcon(rendered: BufferedImage?) {
        if (rendered == null) return
        synchronized(lock) {
            image = rendered
            icon?.image = rendered
        }
    }

    fun start(onActivate: () -> Unit) {
        if (!isSupported()) return
        EventQueue.invokeLater {
            synchronized(lock) {
                if (icon != null) return@invokeLater
                val tray = runCatching { SystemTray.getSystemTray() }.getOrNull() ?: return@invokeLater
                val art = image ?: blank(tray.trayIconSize.width.coerceAtLeast(16))
                val created = TrayIcon(art, tooltip).apply {
                    isImageAutoSize = true
                    // Left-click activates the window; right-click opens our dark floating popup
                    // instead of AWT's legacy white OS menu.
                    addActionListener {
                        DesktopTrayPopup.hide()
                        EventQueue.invokeLater(onActivate)
                    }
                    addMouseListener(
                        object : MouseAdapter() {
                            private var handledOnPress = false

                            override fun mousePressed(e: MouseEvent) {
                                if (e.isPopupTrigger) {
                                    handledOnPress = true
                                    DesktopTrayPopup.toggleAt(resolveTrayAnchor(e), DesktopAwtTray.image)
                                } else {
                                    handledOnPress = false
                                    if (SwingUtilities.isLeftMouseButton(e)) {
                                        DesktopTrayPopup.hide()
                                    }
                                }
                            }

                            override fun mouseReleased(e: MouseEvent) {
                                val trigger = e.isPopupTrigger || SwingUtilities.isRightMouseButton(e)
                                if (!trigger) {
                                    handledOnPress = false
                                    return
                                }
                                val alreadyHandled = handledOnPress
                                handledOnPress = false
                                if (!alreadyHandled) {
                                    DesktopTrayPopup.toggleAt(resolveTrayAnchor(e), DesktopAwtTray.image)
                                }
                            }
                        },
                    )
                }
                runCatching { tray.add(created) }
                    .onSuccess { icon = created }
                    .onFailure { DesktopTrackLog.log("tray unavailable: ${it.message}") }
            }
        }
    }

    fun stop() {
        DesktopTrayPopup.dispose()
        EventQueue.invokeLater {
            synchronized(lock) {
                val current = icon ?: return@invokeLater
                runCatching { SystemTray.getSystemTray().remove(current) }
                icon = null
            }
        }
    }

    /**
     * Re-labels the icon tooltip and refreshes any open tray popup window when playback state moves.
     */
    fun update(title: String?, isPlaying: Boolean) {
        val text = title?.let { "$APP_NAME — $it" } ?: APP_NAME
        EventQueue.invokeLater {
            synchronized(lock) {
                tooltip = text
                val current = icon ?: return@synchronized
                current.toolTip = text
            }
            DesktopTrayPopup.refreshIfVisible()
        }
    }

    private fun resolveTrayAnchor(e: MouseEvent): Point =
        runCatching { MouseInfo.getPointerInfo()?.location }.getOrNull() ?: Point(e.xOnScreen, e.yOnScreen)

    /** PNG bytes to an image AWT can hand the tray. */
    fun decode(png: ByteArray): BufferedImage? =
        runCatching { ImageIO.read(ByteArrayInputStream(png)) }.getOrNull()

    /** A placeholder while the logo is still being rasterised. */
    private fun blank(size: Int) = BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB)

    private const val APP_NAME = "Griffin"
}
