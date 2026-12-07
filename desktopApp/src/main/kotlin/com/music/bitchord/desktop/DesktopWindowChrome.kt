package com.music.bitchord.desktop

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.MutableStateFlow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.drag
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.WindowScope
import bitchord.desktopapp.generated.resources.Res
import bitchord.desktopapp.generated.resources.logo_mark
import org.jetbrains.compose.resources.painterResource
import java.awt.Cursor
import java.awt.MouseInfo
import java.awt.Rectangle
import java.awt.Window

// The window's own frame, drawn by the application rather than by the system.

/** The strip where the system's title bar would have been. */
@Composable
internal fun DesktopTitleBar() {
    // Collected rather than read: [DesktopTitleBarSetting.active] is a plain call, so a composable
    // that only asks it never learns the answer changed.
    val enabled by DesktopTitleBarSetting.enabled.collectAsState()
    if (!DesktopPlatform.drawsOwnWindowFrame || !enabled) return
    val barHeight = if (DesktopPlatform.isWindows) WIN_CAPTION_HEIGHT else CAPTION_HEIGHT
    DesktopTitleBarDragArea(
        Modifier
            .fillMaxWidth()
            .height(barHeight)
            .desktopWindowGlass(),
    ) {
        Box(Modifier.fillMaxSize()) {
            if (DesktopPlatform.isWindows) {
                Row(
                    Modifier
                        .align(Alignment.CenterStart)
                        .padding(start = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Image(
                        painter = painterResource(Res.drawable.logo_mark),
                        contentDescription = null,
                        modifier = Modifier.size(width = 20.dp, height = 13.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = "Griffin",
                        color = Color.White.copy(alpha = 0.85f),
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            DesktopWindowButtons(
                Modifier.align(if (DesktopPlatform.isWindows) Alignment.CenterEnd else Alignment.CenterStart),
            )
            if (DesktopPlatform.isWindows) {
                HorizontalDivider(
                    modifier = Modifier.align(Alignment.BottomCenter).fillMaxWidth(),
                    thickness = 1.dp,
                    color = desktopChromeDivider(),
                )
            }
        }
    }
}

/** Whether there is a title bar at all. */
internal object DesktopTitleBarSetting {

    internal const val KEY = "window_title_bar"

    private val _enabled = MutableStateFlow(DesktopPersistence().boolean(KEY, DesktopPlatform.isWindows))

    /** What Settings shows and writes. */
    val enabled: StateFlow<Boolean> = _enabled

    fun set(value: Boolean) {
        DesktopPersistence().saveBoolean(KEY, value)
        _enabled.value = value
    }
}

/** What the caption buttons act on. */
internal class DesktopWindowActions(
    val minimize: () -> Unit,
    val toggleMaximize: () -> Unit,
    val close: () -> Unit,
)

internal val LocalDesktopWindowActions = staticCompositionLocalOf<DesktopWindowActions?> { null }

/** The window, for the drag area. */
internal val LocalDesktopWindowScope = staticCompositionLocalOf<WindowScope?> { null }

/** A region that moves the window, and maximizes it on a double click. */
@Composable
internal fun DesktopTitleBarDragArea(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit = {},
) {
    val scope = LocalDesktopWindowScope.current
    val actions = LocalDesktopWindowActions.current
    if (!DesktopPlatform.drawsOwnWindowFrame || scope == null) {
        Box(modifier) { content() }
        return
    }
    // Behind the content rather than around it. Wrapped around it, the drag area saw every press
    // in the toolbar too — dragging the volume slider moved the window with it. As a sibling
    // underneath, anything with its own pointer input (buttons, sliders) is hit first and the
    // press never reaches here; only empty toolbar falls through to move the window.
    Box(modifier) {
        Box(Modifier.matchParentSize().captionPress(scope, actions))
        content()
    }
}

/** The caption buttons. Windows uses top-right - □ × controls; macOS uses top-left traffic lights. */
@Composable
internal fun DesktopWindowButtons(modifier: Modifier = Modifier) {
    if (!DesktopPlatform.drawsOwnWindowFrame) return
    val actions = LocalDesktopWindowActions.current ?: return
    val maximized by DesktopWindowMode.maximized.collectAsState()
    val windowInfo = androidx.compose.ui.platform.LocalWindowInfo.current
    val isFocused = windowInfo.isWindowFocused

    if (DesktopPlatform.isWindows) {
        WindowsWindowButtons(
            actions = actions,
            maximized = maximized,
            isFocused = isFocused,
            modifier = modifier,
        )
        return
    }

    val inactiveFill = if (!isFocused && DesktopPlatform.isMac) Color.White.copy(alpha = 0.22f) else null

    Row(
        modifier = modifier.height(CAPTION_HEIGHT).padding(start = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(0.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        MacCaptionButton(DesktopStrings["close", "Close"], MAC_CLOSE, onClick = actions.close, inactiveFill = inactiveFill) { glyph ->
            val reach = GLYPH_HALF.toPx()
            val line = HAIRLINE.toPx()
            drawLine(
                color = glyph,
                start = Offset(center.x - reach, center.y - reach),
                end = Offset(center.x + reach, center.y + reach),
                strokeWidth = line,
                cap = StrokeCap.Round,
            )
            drawLine(
                color = glyph,
                start = Offset(center.x + reach, center.y - reach),
                end = Offset(center.x - reach, center.y + reach),
                strokeWidth = line,
                cap = StrokeCap.Round,
            )
        }
        MacCaptionButton(DesktopStrings["d_minimize", "Minimize"], MAC_MINIMIZE, onClick = actions.minimize, inactiveFill = inactiveFill) { glyph ->
            drawLine(
                color = glyph,
                start = Offset(center.x - GLYPH_HALF.toPx(), center.y),
                end = Offset(center.x + GLYPH_HALF.toPx(), center.y),
                strokeWidth = HAIRLINE.toPx(),
                cap = StrokeCap.Round,
            )
        }
        MacCaptionButton(
            if (maximized) DesktopStrings["d_restore", "Restore"] else DesktopStrings["d_maximize", "Maximize"],
            MAC_MAXIMIZE,
            onClick = actions.toggleMaximize,
            inactiveFill = inactiveFill,
        ) { glyph ->
            val reach = GLYPH_HALF.toPx()
            val line = HAIRLINE.toPx()
            // The opposing corner marks used by macOS' green zoom control. They remain legible at
            // 100% Windows scaling, unlike a tiny outlined square.
            drawLine(glyph, Offset(center.x - reach, center.y + reach), Offset(center.x + reach, center.y - reach), line, StrokeCap.Round)
            drawLine(glyph, Offset(center.x + reach, center.y - reach), Offset(center.x + 1.dp.toPx(), center.y - reach), line, StrokeCap.Round)
            drawLine(glyph, Offset(center.x + reach, center.y - reach), Offset(center.x + reach, center.y - 1.dp.toPx()), line, StrokeCap.Round)
            drawLine(glyph, Offset(center.x - reach, center.y + reach), Offset(center.x - 1.dp.toPx(), center.y + reach), line, StrokeCap.Round)
            drawLine(glyph, Offset(center.x - reach, center.y + reach), Offset(center.x - reach, center.y + 1.dp.toPx()), line, StrokeCap.Round)
        }
    }
}

@Composable
private fun WindowsWindowButtons(
    actions: DesktopWindowActions,
    maximized: Boolean,
    isFocused: Boolean,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.height(WIN_CAPTION_HEIGHT),
        horizontalArrangement = Arrangement.spacedBy(0.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        WindowsCaptionButton(
            label = DesktopStrings["d_minimize", "Minimize"],
            isFocused = isFocused,
            isClose = false,
            onClick = actions.minimize,
        ) { glyph ->
            val half = 5.dp.toPx()
            val stroke = 1.dp.toPx()
            drawLine(
                color = glyph,
                start = Offset(center.x - half, center.y),
                end = Offset(center.x + half, center.y),
                strokeWidth = stroke,
                cap = StrokeCap.Square,
            )
        }
        WindowsCaptionButton(
            label = if (maximized) DesktopStrings["d_restore", "Restore"] else DesktopStrings["d_maximize", "Maximize"],
            isFocused = isFocused,
            isClose = false,
            onClick = actions.toggleMaximize,
        ) { glyph ->
            val stroke = 1.dp.toPx()
            if (!maximized) {
                val boxSize = 9.5.dp.toPx()
                drawRect(
                    color = glyph,
                    topLeft = Offset(center.x - boxSize / 2f, center.y - boxSize / 2f),
                    size = Size(boxSize, boxSize),
                    style = Stroke(width = stroke),
                )
            } else {
                // Windows 11 dual-square restore glyph: front 7.5dp square + offset top/right back edge.
                val front = 7.5.dp.toPx()
                val offset = 2.dp.toPx()
                val left = center.x - (front + offset) / 2f
                val top = center.y - (front + offset) / 2f + offset
                drawRect(
                    color = glyph,
                    topLeft = Offset(left, top),
                    size = Size(front, front),
                    style = Stroke(width = stroke),
                )
                val backLeft = left + offset
                val backTop = top - offset
                val backRight = backLeft + front
                val backBottom = backTop + front
                drawLine(glyph, Offset(backLeft, backTop), Offset(backLeft, top), stroke)
                drawLine(glyph, Offset(backLeft, backTop), Offset(backRight, backTop), stroke)
                drawLine(glyph, Offset(backRight, backTop), Offset(backRight, backBottom), stroke)
                drawLine(glyph, Offset(left + front, backBottom), Offset(backRight, backBottom), stroke)
            }
        }
        WindowsCaptionButton(
            label = DesktopStrings["close", "Close"],
            isFocused = isFocused,
            isClose = true,
            onClick = actions.close,
        ) { glyph ->
            val half = 4.75.dp.toPx()
            val stroke = 1.1.dp.toPx()
            drawLine(
                color = glyph,
                start = Offset(center.x - half, center.y - half),
                end = Offset(center.x + half, center.y + half),
                strokeWidth = stroke,
                cap = StrokeCap.Square,
            )
            drawLine(
                color = glyph,
                start = Offset(center.x + half, center.y - half),
                end = Offset(center.x - half, center.y + half),
                strokeWidth = stroke,
                cap = StrokeCap.Square,
            )
        }
    }
}

@Composable
private fun WindowsCaptionButton(
    label: String,
    isFocused: Boolean,
    isClose: Boolean,
    onClick: () -> Unit,
    glyph: androidx.compose.ui.graphics.drawscope.DrawScope.(Color) -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val background = when {
        hovered && isClose -> WIN_CLOSE_HOVER
        hovered -> WIN_BUTTON_HOVER
        else -> Color.Transparent
    }
    val glyphColor = when {
        hovered && isClose -> Color.White
        hovered || isFocused -> WIN_GLYPH_ACTIVE
        else -> WIN_GLYPH_INACTIVE
    }
    Box(
        Modifier
            .size(width = WIN_CAPTION_WIDTH, height = WIN_CAPTION_HEIGHT)
            .background(background)
            .hoverable(interaction)
            .pointerHoverIcon(PointerIcon.Default)
            .clickable(
                interactionSource = interaction,
                indication = null,
                onClick = onClick,
            )
            .semantics { contentDescription = label }
            .drawBehind { glyph(glyphColor) },
        contentAlignment = Alignment.Center,
    ) {}
}

@Composable
private fun MacCaptionButton(
    label: String,
    fill: Color,
    onClick: () -> Unit,
    inactiveFill: Color? = null,
    glyph: androidx.compose.ui.graphics.drawscope.DrawScope.(Color) -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val buttonColor = if (inactiveFill != null && !hovered) inactiveFill else fill
    Box(
        Modifier
            .size(CAPTION_TOUCH_SIZE)
            .hoverable(interaction)
            // The arrow, not the hand: this is window furniture, and the pointer says so before the
            // click does.
            .pointerHoverIcon(PointerIcon.Default)
            .clickable(
                interactionSource = interaction,
                indication = null,
                onClick = onClick,
            )
            .semantics { contentDescription = label }
            .drawBehind {
                drawCircle(buttonColor, radius = MAC_DOT_RADIUS.toPx())
                if (hovered) glyph(MAC_GLYPH)
            },
        contentAlignment = Alignment.Center,
    ) {}
}

/**
 * The platform's own caption metrics, which is what makes these read as the window's controls
 * rather than the application's.
 */
private val CAPTION_TOUCH_SIZE = 22.dp
private val CAPTION_HEIGHT = 24.dp
private val WIN_CAPTION_WIDTH = 46.dp
private val WIN_CAPTION_HEIGHT = 32.dp
private val MAC_DOT_RADIUS = 6.dp

/** Half the width of a glyph, and the weight every one of them is drawn at. */
private val GLYPH_HALF = 2.5.dp
private val HAIRLINE = 0.75.dp

private val MAC_CLOSE = Color(0xFFFF5F57)
private val MAC_MINIMIZE = Color(0xFFFFBD2E)
private val MAC_MAXIMIZE = Color(0xFF28C840)
private val MAC_GLYPH = Color(0xB3000000)
private val WIN_CLOSE_HOVER = Color(0xFFC42B1C)
private val WIN_BUTTON_HOVER = Color.White.copy(alpha = 0.08f)
private val WIN_GLYPH_ACTIVE = Color.White.copy(alpha = 0.90f)
private val WIN_GLYPH_INACTIVE = Color.White.copy(alpha = 0.45f)

/**
 * A press on empty caption: moves the window, and a second one in quick succession maximizes it,
 * the way the system caption always has.
 *
 * On Windows the move is handed to the system ([DesktopWindowsFrame.startDrag]), which runs its own
 * move loop — DWM slides the window, Aero Snap works, and no edge is left exposed to paint white.
 * On macOS it is handed to AppKit via [DesktopMacFrame.startDrag] for smooth ProMotion dragging.
 * The double click is counted here rather than left to Windows: the area is client area as far as
 * Windows knows, so it never sends the caption's own double click. Without the native frame the
 * window is moved from the pointer, as WindowDraggableArea did.
 */
private fun Modifier.captionPress(scope: WindowScope, actions: DesktopWindowActions?): Modifier =
    pointerInput(scope, actions) {
        var lastPressAt = 0L
        var lastPressPosition = Offset.Zero
        awaitEachGesture {
            val down = awaitFirstDown()
            val double = down.uptimeMillis - lastPressAt <= viewConfiguration.doubleTapTimeoutMillis &&
                (down.position - lastPressPosition).getDistance() <= viewConfiguration.touchSlop
            if (double) {
                lastPressAt = 0L
                down.consume()
                actions?.toggleMaximize()
                return@awaitEachGesture
            }
            lastPressAt = down.uptimeMillis
            lastPressPosition = down.position
            if (DesktopWindowsFrame.startDrag()) return@awaitEachGesture
            if (DesktopPlatform.isMac && DesktopMacFrame.startDrag()) return@awaitEachGesture
            val window = scope.window
            val windowAtStart = window.location
            val pointerAtStart = MouseInfo.getPointerInfo()?.location ?: return@awaitEachGesture
            drag(down.id) {
                val pointer = MouseInfo.getPointerInfo()?.location ?: return@drag
                window.setLocation(
                    windowAtStart.x + pointer.x - pointerAtStart.x,
                    windowAtStart.y + pointer.y - pointerAtStart.y,
                )
            }
        }
    }

/**
 * 8-way window resize handles for undecorated Windows frames when the optional native Win32 frame
 * DLL ([DesktopWindowsFrame]) is unavailable, so users can drag any edge or corner like Chrome.
 */
@Composable
internal fun DesktopWindowResizeHandles() {
    if (!DesktopPlatform.isWindows || DesktopWindowsFrame.available) return
    val scope = LocalDesktopWindowScope.current ?: return
    val maximized by DesktopWindowMode.maximized.collectAsState()
    val fullScreen by DesktopWindowMode.fullScreen.collectAsState()
    if (maximized || fullScreen) return
    val window = scope.window
    Box(Modifier.fillMaxSize()) {
        // 4 edges
        Box(
            Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .padding(horizontal = 10.dp)
                .height(4.dp)
                .windowResizeEdge(window, left = false, top = true, right = false, bottom = false, Cursor.N_RESIZE_CURSOR),
        )
        Box(
            Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(horizontal = 10.dp)
                .height(5.dp)
                .windowResizeEdge(window, left = false, top = false, right = false, bottom = true, Cursor.S_RESIZE_CURSOR),
        )
        Box(
            Modifier
                .align(Alignment.CenterStart)
                .fillMaxHeight()
                .padding(vertical = 10.dp)
                .width(5.dp)
                .windowResizeEdge(window, left = true, top = false, right = false, bottom = false, Cursor.W_RESIZE_CURSOR),
        )
        Box(
            Modifier
                .align(Alignment.CenterEnd)
                .fillMaxHeight()
                .padding(vertical = 10.dp)
                .width(5.dp)
                .windowResizeEdge(window, left = false, top = false, right = true, bottom = false, Cursor.E_RESIZE_CURSOR),
        )
        // 4 corners (TopEnd kept compact at 6dp so Close button 46x32dp stays easy to click)
        Box(
            Modifier
                .align(Alignment.TopStart)
                .size(10.dp)
                .windowResizeEdge(window, left = true, top = true, right = false, bottom = false, Cursor.NW_RESIZE_CURSOR),
        )
        Box(
            Modifier
                .align(Alignment.TopEnd)
                .size(6.dp)
                .windowResizeEdge(window, left = false, top = true, right = true, bottom = false, Cursor.NE_RESIZE_CURSOR),
        )
        Box(
            Modifier
                .align(Alignment.BottomStart)
                .size(10.dp)
                .windowResizeEdge(window, left = true, top = false, right = false, bottom = true, Cursor.SW_RESIZE_CURSOR),
        )
        Box(
            Modifier
                .align(Alignment.BottomEnd)
                .size(10.dp)
                .windowResizeEdge(window, left = false, top = false, right = true, bottom = true, Cursor.SE_RESIZE_CURSOR),
        )
    }
}

private fun Modifier.windowResizeEdge(
    window: Window,
    left: Boolean,
    top: Boolean,
    right: Boolean,
    bottom: Boolean,
    cursorType: Int,
): Modifier = this
    .pointerHoverIcon(PointerIcon(Cursor.getPredefinedCursor(cursorType)))
    .pointerInput(window, left, top, right, bottom) {
        awaitEachGesture {
            val down = awaitFirstDown()
            down.consume()
            val startBounds: Rectangle = window.bounds
            val pointerAtStart = MouseInfo.getPointerInfo()?.location ?: return@awaitEachGesture
            val minW = window.minimumSize.width.coerceAtLeast(640)
            val minH = window.minimumSize.height.coerceAtLeast(480)
            drag(down.id) { change ->
                change.consume()
                val pointer = MouseInfo.getPointerInfo()?.location ?: return@drag
                val dx = pointer.x - pointerAtStart.x
                val dy = pointer.y - pointerAtStart.y
                var newX = startBounds.x
                var newY = startBounds.y
                var newW = startBounds.width
                var newH = startBounds.height
                if (right) newW = (startBounds.width + dx).coerceAtLeast(minW)
                if (bottom) newH = (startBounds.height + dy).coerceAtLeast(minH)
                if (left) {
                    val rightEdge = startBounds.x + startBounds.width
                    newW = (startBounds.width - dx).coerceAtLeast(minW)
                    newX = rightEdge - newW
                }
                if (top) {
                    val bottomEdge = startBounds.y + startBounds.height
                    newH = (startBounds.height - dy).coerceAtLeast(minH)
                    newY = bottomEdge - newH
                }
                window.setBounds(newX, newY, newW, newH)
            }
        }
    }
