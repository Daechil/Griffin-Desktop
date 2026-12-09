package com.music.bitchord.desktop

import androidx.compose.ui.graphics.ImageBitmap
import com.sun.jna.Native
import com.sun.jna.platform.win32.User32
import com.sun.jna.platform.win32.WinDef.HWND
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.awt.AlphaComposite
import java.awt.BasicStroke
import java.awt.Color
import java.awt.Cursor
import java.awt.Dimension
import java.awt.EventQueue
import java.awt.Font
import java.awt.FontMetrics
import java.awt.Frame
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.GraphicsEnvironment
import java.awt.Image
import java.awt.MouseInfo
import java.awt.Point
import java.awt.Rectangle
import java.awt.RenderingHints
import java.awt.Toolkit
import java.awt.Window
import java.awt.event.ActionEvent
import java.awt.event.KeyEvent
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import java.awt.event.WindowEvent
import java.awt.event.WindowFocusListener
import java.awt.geom.Arc2D
import java.awt.geom.Ellipse2D
import java.awt.geom.Line2D
import java.awt.geom.Path2D
import java.awt.geom.RoundRectangle2D
import java.awt.image.BufferedImage
import javax.swing.AbstractAction
import javax.swing.JComponent
import javax.swing.JDialog
import javax.swing.JPanel
import javax.swing.KeyStroke
import javax.swing.SwingUtilities
import javax.swing.WindowConstants

/**
 * Computes screen coordinates for the tray popup so it opens above a bottom taskbar or below a top
 * bar and never overflows [workArea].
 */
internal fun computeTrayPopupPosition(
    anchorX: Int,
    anchorY: Int,
    popupWidth: Int,
    popupHeight: Int,
    workArea: Rectangle,
    margin: Int = POPUP_SCREEN_MARGIN,
): Point {
    val minX = workArea.x + margin
    val maxX = (workArea.x + workArea.width - popupWidth - margin).coerceAtLeast(minX)
    val x = (anchorX - popupWidth / 2).coerceIn(minX, maxX)

    val minY = workArea.y + margin
    val maxY = (workArea.y + workArea.height - popupHeight - margin).coerceAtLeast(minY)
    val openAbove = anchorY >= workArea.y + workArea.height / 2
    val rawY = if (openAbove) anchorY - popupHeight - margin else anchorY + margin
    val y = rawY.coerceIn(minY, maxY)
    return Point(x, y)
}

/**
 * Floating dark popup window opened on system-tray right-click (Windows / macOS).
 *
 * Mirrors Griffin-Desktop's monochrome dark design system (`#18181B`, bundled Pretendard,
 * `8px` radii, crisp vector icons, Windows 11 DWM rounded corners & shadow) instead of AWT's
 * legacy white OS context menu.
 */
internal object DesktopTrayPopup {

    private val artworkScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private var dialog: JDialog? = null
    private var panel: TrayPopupPanel? = null
    private var nativeRounded = false
    private var lastDismissedNanos = 0L
    private var artworkLoadJob: Job? = null

    fun toggleAt(anchor: Point, fallbackLogo: Image?) {
        if (GraphicsEnvironment.isHeadless()) return
        runOnEdt {
            val current = dialog
            if (current != null && current.isVisible) {
                hideOnEdt()
                return@runOnEdt
            }
            if (System.nanoTime() - lastDismissedNanos < REOPEN_GUARD_NANOS) {
                return@runOnEdt
            }
            showOnEdt(anchor, fallbackLogo)
        }
    }

    fun refreshIfVisible() {
        if (GraphicsEnvironment.isHeadless()) return
        runOnEdt {
            val current = dialog ?: return@runOnEdt
            val view = panel ?: return@runOnEdt
            if (!current.isVisible) return@runOnEdt
            applySnapshot(view, fallbackLogo = view.fallbackLogo)
        }
    }

    fun hide() {
        if (GraphicsEnvironment.isHeadless()) return
        runOnEdt { hideOnEdt() }
    }

    fun dispose() {
        if (GraphicsEnvironment.isHeadless()) return
        runOnEdt {
            artworkLoadJob?.cancel()
            artworkLoadJob = null
            dialog?.dispose()
            dialog = null
            panel = null
        }
    }

    private fun showOnEdt(rawAnchor: Point, fallbackLogo: Image?) {
        val dlg = ensureDialog()
        val view = panel ?: return
        applySnapshot(view, fallbackLogo)

        // MouseInfo returns DPI-scaled user-space coordinates matching GraphicsConfiguration.bounds,
        // avoiding AWT TrayIcon's physical-pixel coordinate bug on Windows HiDPI displays.
        val pointerAnchor = runCatching { MouseInfo.getPointerInfo()?.location }.getOrNull() ?: rawAnchor
        val workArea = workAreaFor(pointerAnchor)
        val pos = computeTrayPopupPosition(
            anchorX = pointerAnchor.x,
            anchorY = pointerAnchor.y,
            popupWidth = POPUP_WIDTH,
            popupHeight = POPUP_HEIGHT,
            workArea = workArea,
        )
        dlg.setLocation(pos.x, pos.y)
        dlg.isVisible = true

        if (!nativeRounded) {
            nativeRounded = DesktopWindowsCorners.apply(dlg, rounded = true)
            view.drawFallbackBorder = !nativeRounded
            view.repaint()
        }

        focusPopupWindow(dlg, view)
        EventQueue.invokeLater {
            if (dlg.isVisible && !dlg.isFocused) {
                focusPopupWindow(dlg, view)
            }
        }
    }

    private fun hideOnEdt() {
        artworkLoadJob?.cancel()
        artworkLoadJob = null
        val current = dialog ?: return
        if (current.isVisible) {
            lastDismissedNanos = System.nanoTime()
            current.isVisible = false
        }
        panel?.resetInteraction()
    }

    private fun ensureDialog(): JDialog {
        dialog?.let { return it }
        val view = TrayPopupPanel(onRequestDismiss = ::hideOnEdt)
        val created = JDialog(null as Frame?, false).apply {
            type = Window.Type.POPUP
            isUndecorated = true
            isAlwaysOnTop = true
            isResizable = false
            focusableWindowState = true
            defaultCloseOperation = WindowConstants.HIDE_ON_CLOSE
            background = BG_SURFACE
            contentPane = view
            pack()
            addWindowFocusListener(
                object : WindowFocusListener {
                    override fun windowGainedFocus(e: WindowEvent?) = Unit
                    override fun windowLostFocus(e: WindowEvent?) = hideOnEdt()
                },
            )
            rootPane.getInputMap(JComponent.WHEN_IN_FOCUSED_WINDOW)
                .put(KeyStroke.getKeyStroke(KeyEvent.VK_ESCAPE, 0), ACTION_DISMISS)
            rootPane.actionMap.put(
                ACTION_DISMISS,
                object : AbstractAction() {
                    override fun actionPerformed(e: ActionEvent?) = hideOnEdt()
                },
            )
        }
        dialog = created
        panel = view
        return created
    }

    private fun applySnapshot(view: TrayPopupPanel, fallbackLogo: Image?) {
        val snap = DesktopTrayMenu.snapshot()
        val artworkUrl = snap.artworkUrl
        val cachedArtwork = DesktopArtworkCache.peek(artworkUrl)?.let(::imageBitmapToBufferedImage)
        view.updateState(snap, cachedArtwork, fallbackLogo)

        if (cachedArtwork == null && !artworkUrl.isNullOrBlank()) {
            artworkLoadJob?.cancel()
            artworkLoadJob = artworkScope.launch {
                val loaded = DesktopArtworkCache.load(artworkUrl)?.let(::imageBitmapToBufferedImage) ?: return@launch
                EventQueue.invokeLater {
                    val current = dialog
                    val activeView = panel
                    if (current != null && current.isVisible && activeView != null && activeView.snapshot.artworkUrl == artworkUrl) {
                        activeView.updateArtwork(loaded)
                    }
                }
            }
        } else {
            artworkLoadJob?.cancel()
            artworkLoadJob = null
        }
    }

    private fun workAreaFor(anchor: Point): Rectangle {
        val ge = GraphicsEnvironment.getLocalGraphicsEnvironment()
        val device = ge.screenDevices.firstOrNull { it.defaultConfiguration.bounds.contains(anchor) }
            ?: ge.defaultScreenDevice
        val gc = device.defaultConfiguration
        val bounds = gc.bounds
        val insets = Toolkit.getDefaultToolkit().getScreenInsets(gc)
        return Rectangle(
            bounds.x + insets.left,
            bounds.y + insets.top,
            (bounds.width - insets.left - insets.right).coerceAtLeast(1),
            (bounds.height - insets.top - insets.bottom).coerceAtLeast(1),
        )
    }

    private fun focusPopupWindow(dlg: JDialog, view: JPanel) {
        if (DesktopPlatform.isWindows) {
            runCatching {
                val ptr = Native.getComponentPointer(dlg) ?: return@runCatching
                User32.INSTANCE.SetForegroundWindow(HWND(ptr))
            }
        }
        dlg.toFront()
        dlg.requestFocus()
        view.requestFocusInWindow()
    }

    private fun runOnEdt(block: () -> Unit) {
        if (EventQueue.isDispatchThread()) block() else EventQueue.invokeLater(block)
    }
}

private enum class TrayHitZone {
    HEADER,
    PREVIOUS,
    PLAY_PAUSE,
    NEXT,
    OPEN,
    SETTINGS,
    QUIT,
}

private class TrayPopupPanel(
    private val onRequestDismiss: () -> Unit,
) : JPanel() {

    var snapshot: DesktopTrayMenu.TraySnapshot = DesktopTrayMenu.snapshot()
        private set
    var fallbackLogo: Image? = null
        private set
    var drawFallbackBorder: Boolean = false

    private var artworkImage: BufferedImage? = null
    private var hoveredZone: TrayHitZone? = null
    private var pressedZone: TrayHitZone? = null

    init {
        preferredSize = Dimension(POPUP_WIDTH, POPUP_HEIGHT)
        minimumSize = preferredSize
        maximumSize = preferredSize
        isOpaque = true
        background = BG_SURFACE
        isFocusable = true

        val mouse = object : MouseAdapter() {
            override fun mouseMoved(e: MouseEvent) = updateHover(hitTest(e.point))

            override fun mouseDragged(e: MouseEvent) = updateHover(hitTest(e.point))

            override fun mouseExited(e: MouseEvent) {
                if (hoveredZone != null) {
                    hoveredZone = null
                    cursor = Cursor.getDefaultCursor()
                    toolTipText = null
                    repaint()
                }
            }

            override fun mousePressed(e: MouseEvent) {
                if (!SwingUtilities.isLeftMouseButton(e)) return
                val zone = hitTest(e.point)
                pressedZone = zone?.takeIf(::isZoneEnabled)
                repaint()
            }

            override fun mouseReleased(e: MouseEvent) {
                if (!SwingUtilities.isLeftMouseButton(e)) return
                val activePress = pressedZone
                pressedZone = null
                val releaseZone = hitTest(e.point)
                repaint()
                if (activePress != null && activePress == releaseZone && isZoneEnabled(releaseZone)) {
                    invokeZone(releaseZone)
                }
            }
        }
        addMouseListener(mouse)
        addMouseMotionListener(mouse)
    }

    fun updateState(
        snap: DesktopTrayMenu.TraySnapshot,
        artwork: BufferedImage?,
        logo: Image?,
    ) {
        snapshot = snap
        artworkImage = artwork
        fallbackLogo = logo
        syncTooltip()
        repaint()
    }

    fun updateArtwork(artwork: BufferedImage) {
        artworkImage = artwork
        repaint()
    }

    fun resetInteraction() {
        hoveredZone = null
        pressedZone = null
        cursor = Cursor.getDefaultCursor()
        toolTipText = null
        repaint()
    }

    private fun updateHover(zone: TrayHitZone?) {
        val enabled = zone != null && isZoneEnabled(zone)
        val nextCursor = if (enabled) Cursor.getPredefinedCursor(Cursor.HAND_CURSOR) else Cursor.getDefaultCursor()
        if (cursor != nextCursor) cursor = nextCursor
        if (hoveredZone != zone) {
            hoveredZone = zone
            syncTooltip()
            repaint()
        }
    }

    private fun syncTooltip() {
        toolTipText = when (hoveredZone) {
            TrayHitZone.PREVIOUS -> DesktopStrings["widget_previous", "Previous"]
            TrayHitZone.PLAY_PAUSE -> if (snapshot.isPlaying) DesktopStrings["pause", "Pause"] else DesktopStrings["play", "Play"]
            TrayHitZone.NEXT -> DesktopStrings["widget_next", "Next"]
            else -> null
        }
    }

    private fun hasTrack(): Boolean = !snapshot.songTitle.isNullOrBlank()

    private fun isZoneEnabled(zone: TrayHitZone): Boolean = when (zone) {
        TrayHitZone.PREVIOUS, TrayHitZone.PLAY_PAUSE, TrayHitZone.NEXT -> hasTrack()
        else -> true
    }

    private fun hitTest(p: Point): TrayHitZone? = when {
        HEADER_RECT.contains(p) -> TrayHitZone.HEADER
        PREV_RECT.contains(p) -> TrayHitZone.PREVIOUS
        PLAY_RECT.contains(p) -> TrayHitZone.PLAY_PAUSE
        NEXT_RECT.contains(p) -> TrayHitZone.NEXT
        OPEN_RECT.contains(p) -> TrayHitZone.OPEN
        SETTINGS_RECT.contains(p) -> TrayHitZone.SETTINGS
        QUIT_RECT.contains(p) -> TrayHitZone.QUIT
        else -> null
    }

    private fun invokeZone(zone: TrayHitZone) {
        val snap = snapshot
        when (zone) {
            TrayHitZone.HEADER, TrayHitZone.OPEN -> {
                onRequestDismiss()
                EventQueue.invokeLater(snap.onOpenPlayer)
            }
            TrayHitZone.PREVIOUS -> EventQueue.invokeLater(snap.onPrevious)
            TrayHitZone.PLAY_PAUSE -> EventQueue.invokeLater(snap.onPlayPause)
            TrayHitZone.NEXT -> EventQueue.invokeLater(snap.onNext)
            TrayHitZone.SETTINGS -> {
                onRequestDismiss()
                EventQueue.invokeLater(snap.onOpenSettings)
            }
            TrayHitZone.QUIT -> {
                onRequestDismiss()
                EventQueue.invokeLater(snap.onQuit)
            }
        }
    }

    override fun paintComponent(g: Graphics) {
        val g2 = g.create() as Graphics2D
        try {
            configureQualityHints(g2)

            g2.color = BG_SURFACE
            g2.fillRect(0, 0, width, height)

            paintHeader(g2)
            paintTransportRow(g2)
            paintDivider(g2, DIVIDER_1_Y)
            paintNavRow(
                g2 = g2,
                rect = OPEN_RECT,
                zone = TrayHitZone.OPEN,
                label = DesktopStrings["widget_open_bitchord", "Open BitChord"],
                iconPainter = ::drawOpenWindowIcon,
            )
            paintNavRow(
                g2 = g2,
                rect = SETTINGS_RECT,
                zone = TrayHitZone.SETTINGS,
                label = DesktopStrings["settings", "Settings"],
                iconPainter = ::drawSlidersIcon,
            )
            paintDivider(g2, DIVIDER_2_Y)
            paintQuitRow(g2)

            if (drawFallbackBorder) {
                g2.color = BORDER_FALLBACK
                g2.stroke = STROKE_1PX
                g2.draw(RoundRectangle2D.Float(0.5f, 0.5f, width - 1f, height - 1f, 8f, 8f))
            }
        } finally {
            g2.dispose()
        }
    }

    private fun paintHeader(g2: Graphics2D) {
        val hoverBg = interactiveFill(TrayHitZone.HEADER, ROW_HOVER, ROW_PRESS)
        if (hoverBg != null) {
            g2.color = hoverBg
            g2.fill(roundRect(HEADER_RECT, RADIUS_SM))
        }

        val artRect = Rectangle(CONTENT_LEFT, HEADER_RECT.y + (HEADER_RECT.height - ART_SIZE) / 2, ART_SIZE, ART_SIZE)
        paintArtwork(g2, artRect)

        val textX = artRect.x + artRect.width + 10
        val textMaxWidth = (CONTENT_RIGHT - textX).coerceAtLeast(24)

        val titleText = snapshot.songTitle?.takeIf { it.isNotBlank() } ?: APP_NAME
        val subtitleText = snapshot.songArtist?.takeIf { it.isNotBlank() }
            ?: if (hasTrack()) "" else DesktopStrings["nothing_playing", "Nothing playing"]

        g2.font = TrayFonts.title
        val titleFm = g2.fontMetrics
        g2.font = TrayFonts.subtitle
        val subFm = g2.fontMetrics

        if (subtitleText.isBlank()) {
            val titleY = baselineCentered(HEADER_RECT.y, HEADER_RECT.height, titleFm)
            g2.font = TrayFonts.title
            g2.color = TEXT_PRIMARY
            g2.drawString(ellipsize(titleText, titleFm, textMaxWidth), textX, titleY)
        } else {
            val gap = 2
            val blockHeight = titleFm.ascent + gap + subFm.ascent
            val top = HEADER_RECT.y + (HEADER_RECT.height - blockHeight) / 2
            val titleY = top + titleFm.ascent - 1
            val subY = top + titleFm.ascent + gap + subFm.ascent

            g2.font = TrayFonts.title
            g2.color = TEXT_PRIMARY
            g2.drawString(ellipsize(titleText, titleFm, textMaxWidth), textX, titleY)

            g2.font = TrayFonts.subtitle
            g2.color = TEXT_SECONDARY
            g2.drawString(ellipsize(subtitleText, subFm, textMaxWidth), textX, subY)
        }
    }

    private fun paintArtwork(g2: Graphics2D, rect: Rectangle) {
        val clipShape = roundRect(rect, RADIUS_SM)
        val savedClip = g2.clip
        g2.clip(clipShape)
        g2.color = ART_PLACEHOLDER_BG
        g2.fillRect(rect.x, rect.y, rect.width, rect.height)

        val art = artworkImage
        val logo = fallbackLogo
        if (art != null) {
            val side = minOf(art.width, art.height).coerceAtLeast(1)
            val sx = (art.width - side) / 2
            val sy = (art.height - side) / 2
            g2.drawImage(
                art,
                rect.x,
                rect.y,
                rect.x + rect.width,
                rect.y + rect.height,
                sx,
                sy,
                sx + side,
                sy + side,
                null,
            )
        } else if (logo != null && !hasTrack()) {
            val inset = 8
            g2.drawImage(
                logo,
                rect.x + inset,
                rect.y + inset,
                rect.width - inset * 2,
                rect.height - inset * 2,
                null,
            )
        } else {
            drawMusicNoteIcon(
                g2 = g2,
                cx = rect.x + rect.width / 2f,
                cy = rect.y + rect.height / 2f,
                color = TEXT_SECONDARY,
            )
        }
        g2.clip = savedClip

        g2.color = ART_BORDER
        g2.stroke = STROKE_1PX
        g2.draw(RoundRectangle2D.Float(rect.x + 0.5f, rect.y + 0.5f, rect.width - 1f, rect.height - 1f, RADIUS_SM, RADIUS_SM))
    }

    private fun paintTransportRow(g2: Graphics2D) {
        val enabled = hasTrack()
        paintSecondaryTransportButton(g2, PREV_RECT, TrayHitZone.PREVIOUS, enabled) { cx, cy, color ->
            drawSkipIcon(g2, cx, cy, color, forward = false)
        }
        paintPrimaryTransportButton(g2, PLAY_RECT, TrayHitZone.PLAY_PAUSE, enabled, snapshot.isPlaying)
        paintSecondaryTransportButton(g2, NEXT_RECT, TrayHitZone.NEXT, enabled) { cx, cy, color ->
            drawSkipIcon(g2, cx, cy, color, forward = true)
        }
    }

    private fun paintSecondaryTransportButton(
        g2: Graphics2D,
        rect: Rectangle,
        zone: TrayHitZone,
        enabled: Boolean,
        drawGlyph: (Float, Float, Color) -> Unit,
    ) {
        val fill = when {
            !enabled -> BTN_SECONDARY_REST
            pressedZone == zone -> BTN_SECONDARY_PRESS
            hoveredZone == zone -> BTN_SECONDARY_HOVER
            else -> BTN_SECONDARY_REST
        }
        g2.color = fill
        g2.fill(roundRect(rect, RADIUS_SM))
        drawGlyph(
            rect.x + rect.width / 2f,
            rect.y + rect.height / 2f,
            if (enabled) TEXT_PRIMARY else TEXT_DISABLED,
        )
    }

    private fun paintPrimaryTransportButton(
        g2: Graphics2D,
        rect: Rectangle,
        zone: TrayHitZone,
        enabled: Boolean,
        playing: Boolean,
    ) {
        val fill = when {
            !enabled -> BTN_SECONDARY_REST
            pressedZone == zone -> BTN_PRIMARY_PRESS
            hoveredZone == zone -> BTN_PRIMARY_HOVER
            else -> BTN_PRIMARY_REST
        }
        val glyphColor = if (enabled) BTN_PRIMARY_FG else TEXT_DISABLED
        g2.color = fill
        g2.fill(roundRect(rect, RADIUS_SM))
        val cx = rect.x + rect.width / 2f
        val cy = rect.y + rect.height / 2f
        if (playing) drawPauseIcon(g2, cx, cy, glyphColor) else drawPlayIcon(g2, cx, cy, glyphColor)
    }

    private fun paintNavRow(
        g2: Graphics2D,
        rect: Rectangle,
        zone: TrayHitZone,
        label: String,
        iconPainter: (Graphics2D, Float, Float, Color) -> Unit,
    ) {
        val bg = interactiveFill(zone, ROW_HOVER, ROW_PRESS)
        if (bg != null) {
            g2.color = bg
            g2.fill(roundRect(rect, RADIUS_SM))
        }
        val iconCx = CONTENT_LEFT + ROW_ICON_SIZE / 2f
        val cy = rect.y + rect.height / 2f
        val active = hoveredZone == zone || pressedZone == zone
        iconPainter(g2, iconCx, cy, if (active) TEXT_PRIMARY else TEXT_SECONDARY)

        g2.font = TrayFonts.menu
        val fm = g2.fontMetrics
        g2.color = TEXT_PRIMARY
        val textX = CONTENT_LEFT + ROW_ICON_SIZE + 10
        val maxW = (CONTENT_RIGHT - textX).coerceAtLeast(24)
        g2.drawString(ellipsize(label, fm, maxW), textX, baselineCentered(rect.y, rect.height, fm))
    }

    private fun paintQuitRow(g2: Graphics2D) {
        val active = hoveredZone == TrayHitZone.QUIT || pressedZone == TrayHitZone.QUIT
        val bg = interactiveFill(TrayHitZone.QUIT, DESTRUCTIVE_HOVER_BG, DESTRUCTIVE_PRESS_BG)
        if (bg != null) {
            g2.color = bg
            g2.fill(roundRect(QUIT_RECT, RADIUS_SM))
        }
        val fg = if (active) DESTRUCTIVE_FG else TEXT_QUIT_REST
        val iconCx = CONTENT_LEFT + ROW_ICON_SIZE / 2f
        val cy = QUIT_RECT.y + QUIT_RECT.height / 2f
        drawPowerIcon(g2, iconCx, cy, fg)

        g2.font = TrayFonts.menu
        val fm = g2.fontMetrics
        g2.color = fg
        val textX = CONTENT_LEFT + ROW_ICON_SIZE + 10
        val maxW = (CONTENT_RIGHT - textX).coerceAtLeast(24)
        val label = DesktopStrings["d_quit_bitchord", "Quit BitChord"]
        g2.drawString(ellipsize(label, fm, maxW), textX, baselineCentered(QUIT_RECT.y, QUIT_RECT.height, fm))
    }

    private fun paintDivider(g2: Graphics2D, y: Int) {
        g2.color = DIVIDER_COLOR
        g2.fillRect(0, y, width, 1)
    }

    private fun interactiveFill(zone: TrayHitZone, hover: Color, press: Color): Color? = when {
        pressedZone == zone -> press
        hoveredZone == zone -> hover
        else -> null
    }
}

private fun configureQualityHints(g2: Graphics2D) {
    g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
    g2.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_LCD_HRGB)
    g2.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY)
    g2.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC)
    g2.setRenderingHint(RenderingHints.KEY_STROKE_CONTROL, RenderingHints.VALUE_STROKE_PURE)
}

private fun roundRect(r: Rectangle, radius: Float): RoundRectangle2D.Float =
    RoundRectangle2D.Float(r.x.toFloat(), r.y.toFloat(), r.width.toFloat(), r.height.toFloat(), radius, radius)

private fun baselineCentered(top: Int, height: Int, fm: FontMetrics): Int =
    top + (height - (fm.ascent + fm.descent)) / 2 + fm.ascent

private fun ellipsize(text: String, fm: FontMetrics, maxWidth: Int): String {
    if (fm.stringWidth(text) <= maxWidth) return text
    val ellipsis = "…"
    val ellipsisW = fm.stringWidth(ellipsis)
    if (ellipsisW >= maxWidth) return ellipsis
    var lo = 0
    var hi = text.length
    while (lo < hi) {
        val mid = (lo + hi + 1) ushr 1
        if (fm.stringWidth(text.substring(0, mid)) + ellipsisW <= maxWidth) {
            lo = mid
        } else {
            hi = mid - 1
        }
    }
    return text.substring(0, lo).trimEnd() + ellipsis
}

private fun imageBitmapToBufferedImage(bitmap: ImageBitmap): BufferedImage? {
    val w = bitmap.width
    val h = bitmap.height
    if (w <= 0 || h <= 0) return null
    val pixels = IntArray(w * h)
    bitmap.readPixels(pixels)
    return BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB).apply {
        setRGB(0, 0, w, h, pixels, 0, w)
    }
}

private fun drawPlayIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color) {
    g2.color = color
    val path = Path2D.Float().apply {
        moveTo(cx - 4.2f, cy - 5.5f)
        lineTo(cx + 5.8f, cy)
        lineTo(cx - 4.2f, cy + 5.5f)
        closePath()
    }
    g2.fill(path)
}

private fun drawPauseIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color) {
    g2.color = color
    g2.fill(RoundRectangle2D.Float(cx - 4.6f, cy - 5.5f, 3.2f, 11f, 1.4f, 1.4f))
    g2.fill(RoundRectangle2D.Float(cx + 1.4f, cy - 5.5f, 3.2f, 11f, 1.4f, 1.4f))
}

private fun drawSkipIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color, forward: Boolean) {
    g2.color = color
    val halfH = 4.8f
    val barW = 2.0f
    if (forward) {
        val tri = Path2D.Float().apply {
            moveTo(cx - 5.5f, cy - halfH)
            lineTo(cx + 2.2f, cy)
            lineTo(cx - 5.5f, cy + halfH)
            closePath()
        }
        g2.fill(tri)
        g2.fill(RoundRectangle2D.Float(cx + 3.2f, cy - halfH, barW, halfH * 2f, 1.2f, 1.2f))
    } else {
        g2.fill(RoundRectangle2D.Float(cx - 5.2f, cy - halfH, barW, halfH * 2f, 1.2f, 1.2f))
        val tri = Path2D.Float().apply {
            moveTo(cx + 5.5f, cy - halfH)
            lineTo(cx - 2.2f, cy)
            lineTo(cx + 5.5f, cy + halfH)
            closePath()
        }
        g2.fill(tri)
    }
}

private fun drawMusicNoteIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color) {
    g2.color = color
    val oldComposite = g2.composite
    g2.composite = AlphaComposite.SrcOver
    g2.fill(Ellipse2D.Float(cx - 5.0f, cy + 1.2f, 5.2f, 4.2f))
    g2.stroke = STROKE_1_6PX
    g2.draw(Line2D.Float(cx - 0.3f, cy + 2.8f, cx - 0.3f, cy - 5.8f))
    g2.draw(Line2D.Float(cx - 0.3f, cy - 5.8f, cx + 4.4f, cy - 3.8f))
    g2.composite = oldComposite
}

private fun drawOpenWindowIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color) {
    g2.color = color
    g2.stroke = STROKE_1_5PX
    val s = 5.4f
    val box = Path2D.Float().apply {
        moveTo(cx + 0.5f, cy - s)
        lineTo(cx - s + 1.5f, cy - s)
        quadTo(cx - s, cy - s, cx - s, cy - s + 1.5f)
        lineTo(cx - s, cy + s - 1.5f)
        quadTo(cx - s, cy + s, cx - s + 1.5f, cy + s)
        lineTo(cx + s - 1.5f, cy + s)
        quadTo(cx + s, cy + s, cx + s, cy + s - 1.5f)
        lineTo(cx + s, cy - 0.5f)
    }
    g2.draw(box)
    g2.draw(Line2D.Float(cx - 0.6f, cy + 0.6f, cx + s, cy - s))
    val arrow = Path2D.Float().apply {
        moveTo(cx + 1.8f, cy - s)
        lineTo(cx + s, cy - s)
        lineTo(cx + s, cy - 1.8f)
    }
    g2.draw(arrow)
}

private fun drawSlidersIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color) {
    g2.color = color
    g2.stroke = STROKE_1_5PX
    // Top slider
    g2.draw(Line2D.Float(cx - 6f, cy - 3.6f, cx + 0.2f, cy - 3.6f))
    g2.draw(Line2D.Float(cx + 3.8f, cy - 3.6f, cx + 6f, cy - 3.6f))
    g2.draw(Ellipse2D.Float(cx + 0.2f, cy - 5.4f, 3.6f, 3.6f))
    // Middle slider
    g2.draw(Line2D.Float(cx - 6f, cy, cx - 3.8f, cy))
    g2.draw(Line2D.Float(cx - 0.2f, cy, cx + 6f, cy))
    g2.draw(Ellipse2D.Float(cx - 3.8f, cy - 1.8f, 3.6f, 3.6f))
    // Bottom slider
    g2.draw(Line2D.Float(cx - 6f, cy + 3.6f, cx + 1.2f, cy + 3.6f))
    g2.draw(Line2D.Float(cx + 4.8f, cy + 3.6f, cx + 6f, cy + 3.6f))
    g2.draw(Ellipse2D.Float(cx + 1.2f, cy + 1.8f, 3.6f, 3.6f))
}

private fun drawPowerIcon(g2: Graphics2D, cx: Float, cy: Float, color: Color) {
    g2.color = color
    g2.stroke = STROKE_1_5PX
    val r = 5.2f
    g2.draw(Arc2D.Float(cx - r, cy - r + 0.5f, r * 2f, r * 2f, 128f, 284f, Arc2D.OPEN))
    g2.draw(Line2D.Float(cx, cy - 5.8f, cx, cy - 0.6f))
}

private object TrayFonts {
    private val regularBase: Font by lazy { loadFont("pretendard_regular.ttf", Font.PLAIN) }
    private val mediumBase: Font by lazy { loadFont("pretendard_medium.ttf", Font.PLAIN) }
    private val semiBoldBase: Font by lazy { loadFont("pretendard_semibold.ttf", Font.BOLD) }

    val title: Font by lazy { semiBoldBase.deriveFont(13.5f) }
    val subtitle: Font by lazy { regularBase.deriveFont(12f) }
    val menu: Font by lazy { mediumBase.deriveFont(13f) }

    private fun loadFont(fileName: String, fallbackStyle: Int): Font {
        val path = "composeResources/bitchord.desktopapp.generated.resources/font/$fileName"
        val loaded = runCatching {
            TrayFonts::class.java.classLoader.getResourceAsStream(path)?.use { stream ->
                Font.createFont(Font.TRUETYPE_FONT, stream)
            }
        }.getOrNull()
        if (loaded != null) return loaded
        val fallbackFamily = if (DesktopPlatform.isWindows) "Segoe UI" else Font.SANS_SERIF
        return Font(fallbackFamily, fallbackStyle, 13)
    }
}

private const val APP_NAME = "Griffin"
private const val POPUP_SCREEN_MARGIN = 8
private const val REOPEN_GUARD_NANOS = 250_000_000L
private const val ACTION_DISMISS = "dismiss-tray-popup"

private const val POPUP_WIDTH = 264
private const val POPUP_HEIGHT = 244
private const val CONTENT_LEFT = 16
private const val CONTENT_RIGHT = 248
private const val ART_SIZE = 40
private const val ROW_ICON_SIZE = 15
private const val RADIUS_SM = 8f

private val HEADER_RECT = Rectangle(8, 8, 248, 54)
private val PREV_RECT = Rectangle(16, 68, 68, 34)
private val PLAY_RECT = Rectangle(90, 68, 84, 34)
private val NEXT_RECT = Rectangle(180, 68, 68, 34)
private const val DIVIDER_1_Y = 112
private val OPEN_RECT = Rectangle(8, 119, 248, 34)
private val SETTINGS_RECT = Rectangle(8, 155, 248, 34)
private const val DIVIDER_2_Y = 195
private val QUIT_RECT = Rectangle(8, 202, 248, 34)

private val BG_SURFACE = Color(0x18, 0x18, 0x1B)
private val BORDER_FALLBACK = Color(255, 255, 255, 32)
private val DIVIDER_COLOR = Color(255, 255, 255, 23)
private val ROW_HOVER = Color(255, 255, 255, 20)
private val ROW_PRESS = Color(255, 255, 255, 30)
private val ART_PLACEHOLDER_BG = Color(0x26, 0x26, 0x2B)
private val ART_BORDER = Color(255, 255, 255, 26)
private val BTN_SECONDARY_REST = Color(0x25, 0x25, 0x2A)
private val BTN_SECONDARY_HOVER = Color(0x33, 0x33, 0x3A)
private val BTN_SECONDARY_PRESS = Color(0x3E, 0x3E, 0x46)
private val BTN_PRIMARY_REST = Color(0xFF, 0xFF, 0xFF)
private val BTN_PRIMARY_HOVER = Color(0xEA, 0xEA, 0xEF)
private val BTN_PRIMARY_PRESS = Color(0xD6, 0xD6, 0xDC)
private val BTN_PRIMARY_FG = Color(0x10, 0x10, 0x13)
private val TEXT_PRIMARY = Color(0xFF, 0xFF, 0xFF)
private val TEXT_SECONDARY = Color(0xA1, 0xA1, 0xAA)
private val TEXT_DISABLED = Color(0x63, 0x63, 0x6A)
private val TEXT_QUIT_REST = Color(0xD4, 0xD4, 0xD8)
private val DESTRUCTIVE_HOVER_BG = Color(255, 69, 58, 36)
private val DESTRUCTIVE_PRESS_BG = Color(255, 69, 58, 56)
private val DESTRUCTIVE_FG = Color(0xFF, 0x69, 0x61)

private val STROKE_1PX = BasicStroke(1.0f)
private val STROKE_1_5PX = BasicStroke(1.5f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND)
private val STROKE_1_6PX = BasicStroke(1.6f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND)
