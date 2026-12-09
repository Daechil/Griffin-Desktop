package com.music.bitchord.desktop

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Fullscreen
import androidx.compose.material.icons.rounded.FullscreenExit
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.music.bitchord.ui.icons.BitChordIcons
import kotlinx.coroutines.launch

/**
 * The phone's player sheet, for a window: the shared player rises over the page
 * the way Android's full-screen bottom sheet brings it up, and goes back down
 * the same ways — a downward drag anywhere the player does not claim for
 * itself, clicking the top-left Back pill, or Escape (which the window routes
 * through [com.music.bitchord.ui.player.PlayerBack] first, so the lyrics or
 * the queue close before the sheet does).
 *
 * Drawn inside the window rather than as Material's modal sheet: that one is a
 * focusable popup on the desktop, and would take the media keys and the
 * window's shortcuts away for as long as the player was up.
 */
@Composable
internal fun DesktopPlayerSheet(
    visible: Boolean,
    onDismiss: () -> Unit,
    queueShowing: Boolean = false,
    upcomingCount: Int = 0,
    onSelectLyrics: () -> Unit = {},
    onSelectQueue: () -> Unit = {},
    fullScreen: Boolean = false,
    onToggleFullScreen: () -> Unit = {},
    content: @Composable BoxScope.(windowWidth: Dp, windowHeight: Dp) -> Unit,
) {
    // Mounted while it animates out, so the slide down is seen.
    var mounted by remember { mutableStateOf(visible) }
    if (visible) mounted = true
    if (!mounted) return

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val windowWidth = maxWidth
        val windowHeight = maxHeight
        val heightPx = with(LocalDensity.current) { maxHeight.toPx() }
        val offset = remember { Animatable(heightPx) }
        val scope = rememberCoroutineScope()

        LaunchedEffect(visible) {
            if (visible) {
                offset.animateTo(0f, tween(SHEET_OPEN_MS, easing = FastOutSlowInEasing))
            } else {
                offset.animateTo(heightPx, tween(SHEET_CLOSE_MS, easing = FastOutSlowInEasing))
                mounted = false
            }
        }

        val dragState = rememberDraggableState { delta ->
            scope.launch { offset.snapTo((offset.value + delta).coerceIn(0f, heightPx)) }
        }
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer { translationY = offset.value }
                .draggable(
                    state = dragState,
                    orientation = Orientation.Vertical,
                    onDragStopped = { velocity ->
                        if (offset.value > heightPx * DISMISS_FRACTION || velocity > DISMISS_VELOCITY) {
                            onDismiss()
                        } else {
                            offset.animateTo(0f, tween(SHEET_SETTLE_MS, easing = FastOutSlowInEasing))
                        }
                    },
                ),
        ) {
            content(windowWidth, windowHeight)
            DesktopPlayerTopBar(
                queueShowing = queueShowing,
                upcomingCount = upcomingCount,
                onDismiss = onDismiss,
                onSelectLyrics = onSelectLyrics,
                onSelectQueue = onSelectQueue,
                fullScreen = fullScreen,
                onToggleFullScreen = onToggleFullScreen,
                modifier = Modifier.align(Alignment.TopCenter),
            )
        }
    }
}

@Composable
private fun DesktopPlayerTopBar(
    queueShowing: Boolean,
    upcomingCount: Int,
    onDismiss: () -> Unit,
    onSelectLyrics: () -> Unit,
    onSelectQueue: () -> Unit,
    fullScreen: Boolean,
    onToggleFullScreen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(TOP_BAR_HEIGHT)
            .padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        val backInteraction = remember { MutableInteractionSource() }
        val backHovered by backInteraction.collectIsHoveredAsState()
        val backPressed by backInteraction.collectIsPressedAsState()
        val backBg by animateColorAsState(
            targetValue = if (backHovered || backPressed) PILL_SURFACE_HOVER else PILL_SURFACE,
            animationSpec = tween(120),
            label = "playerBackBg",
        )
        val backScale by animateFloatAsState(
            targetValue = if (backPressed) 0.96f else 1f,
            animationSpec = tween(90),
            label = "playerBackScale",
        )
        DesktopTooltip(DesktopStrings["d_close_player_shortcut", "Close player (Esc)"]) {
            Row(
                modifier = Modifier
                    .graphicsLayer {
                        scaleX = backScale
                        scaleY = backScale
                    }
                    .clip(RoundedCornerShape(999.dp))
                    .background(backBg)
                    .border(1.dp, PILL_BORDER, RoundedCornerShape(999.dp))
                    .hoverable(backInteraction)
                    .pointerHoverIcon(PointerIcon.Hand)
                    .clickable(interactionSource = backInteraction, indication = null, onClick = onDismiss)
                    .padding(horizontal = 13.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    imageVector = Icons.Rounded.KeyboardArrowDown,
                    contentDescription = DesktopStrings["d_close_player", "Close player"],
                    tint = Color.White,
                    modifier = Modifier.size(18.dp),
                )
                Spacer(Modifier.width(4.dp))
                Text(
                    text = DesktopStrings["d_player_back", "Back"],
                    color = Color.White.copy(alpha = 0.94f),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.Medium,
                )
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(PILL_SURFACE)
                    .border(1.dp, PILL_BORDER, RoundedCornerShape(999.dp))
                    .padding(3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                PlayerPaneSegment(
                    icon = BitChordIcons.LyricsQuote,
                    label = DesktopStrings["lyrics", "Lyrics"],
                    selected = !queueShowing,
                    onClick = onSelectLyrics,
                )
                val upNextLabel = if (upcomingCount > 0) {
                    "${DesktopStrings["up_next", "Up Next"]} · $upcomingCount"
                } else {
                    DesktopStrings["up_next", "Up Next"]
                }
                PlayerPaneSegment(
                    icon = BitChordIcons.Queue,
                    label = upNextLabel,
                    selected = queueShowing,
                    onClick = onSelectQueue,
                )
            }

            val fsInteraction = remember { MutableInteractionSource() }
            val fsHovered by fsInteraction.collectIsHoveredAsState()
            val fsPressed by fsInteraction.collectIsPressedAsState()
            val fsBg by animateColorAsState(
                targetValue = if (fsHovered || fsPressed) PILL_SURFACE_HOVER else PILL_SURFACE,
                animationSpec = tween(120),
                label = "playerFsBg",
            )
            val fsScale by animateFloatAsState(
                targetValue = if (fsPressed) 0.96f else 1f,
                animationSpec = tween(90),
                label = "playerFsScale",
            )
            DesktopTooltip(
                if (fullScreen) {
                    DesktopStrings["d_exit_fullscreen_shortcut", "Exit fullscreen (F11)"]
                } else {
                    DesktopStrings["d_fullscreen_shortcut", "Fullscreen (F11)"]
                },
            ) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .graphicsLayer {
                            scaleX = fsScale
                            scaleY = fsScale
                        }
                        .clip(CircleShape)
                        .background(fsBg)
                        .border(1.dp, PILL_BORDER, CircleShape)
                        .hoverable(fsInteraction)
                        .pointerHoverIcon(PointerIcon.Hand)
                        .clickable(interactionSource = fsInteraction, indication = null, onClick = onToggleFullScreen),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (fullScreen) Icons.Rounded.FullscreenExit else Icons.Rounded.Fullscreen,
                        contentDescription = if (fullScreen) {
                            DesktopStrings["d_exit_fullscreen_shortcut", "Exit fullscreen (F11)"]
                        } else {
                            DesktopStrings["d_fullscreen_shortcut", "Fullscreen (F11)"]
                        },
                        tint = Color.White.copy(alpha = 0.92f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun PlayerPaneSegment(
    icon: ImageVector,
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val background by animateColorAsState(
        targetValue = when {
            selected -> Color.White.copy(alpha = 0.22f)
            hovered -> Color.White.copy(alpha = 0.10f)
            else -> Color.Transparent
        },
        animationSpec = tween(120),
        label = "playerSegmentBg",
    )
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(background)
            .hoverable(interaction)
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (selected) Color.White else Color.White.copy(alpha = 0.72f),
            modifier = Modifier.size(15.dp),
        )
        Spacer(Modifier.width(5.dp))
        Text(
            text = label,
            color = if (selected) Color.White else Color.White.copy(alpha = 0.74f),
            style = MaterialTheme.typography.labelLarge,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
        )
    }
}

private val TOP_BAR_HEIGHT = 52.dp
private val PILL_SURFACE = Color.Black.copy(alpha = 0.36f)
private val PILL_SURFACE_HOVER = Color.Black.copy(alpha = 0.54f)
private val PILL_BORDER = Color.White.copy(alpha = 0.14f)

private const val SHEET_OPEN_MS = 360
private const val SHEET_CLOSE_MS = 280
private const val SHEET_SETTLE_MS = 220
private const val DISMISS_FRACTION = 0.25f
private const val DISMISS_VELOCITY = 1_600f
