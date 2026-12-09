package com.music.bitchord.ui.components

import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.music.bitchord.ui.player.PlayerSettings

/** Unified corner-radius scale shared across desktop lists, buttons, cards, and overlays. */
internal object DesktopUiRadius {
    val Xs = 6.dp
    val Sm = 8.dp
    val Md = 12.dp
    val Lg = 16.dp
}

/**
 * Quiet desktop hover and optional press wash for full-width list rows.
 *
 * Draws the subtle highlight in the draw phase after content so it composites cleanly over
 * opaque row backgrounds (such as swipe-to-queue wrappers) without extra layout boxes.
 */
@Composable
internal fun Modifier.desktopRowHover(
    enabled: Boolean = true,
    cornerRadius: Dp = DesktopUiRadius.Sm,
    horizontalInset: Dp = 8.dp,
    interactionSource: MutableInteractionSource? = null,
): Modifier {
    if (!enabled) return this
    val interaction = interactionSource ?: remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val reduceAnimation by PlayerSettings.reduceAnimation.collectAsStateWithLifecycle()
    val light = MaterialTheme.colorScheme.surface.luminance() > 0.5f
    val washColor = if (light) Color.Black else Color.White
    val targetAlpha = when {
        pressed -> if (light) 0.08f else 0.10f
        hovered -> if (light) 0.05f else 0.065f
        else -> 0f
    }
    val washAlpha by animateFloatAsState(
        targetValue = targetAlpha,
        animationSpec = if (reduceAnimation) snap() else tween(HOVER_FADE_MS),
        label = "desktopRowHoverAlpha",
    )
    return this
        .hoverable(interaction)
        .pointerHoverIcon(PointerIcon.Hand)
        .drawWithContent {
            drawContent()
            if (washAlpha > 0.001f) {
                val insetPx = horizontalInset.toPx()
                val radiusPx = cornerRadius.toPx()
                val width = (size.width - insetPx * 2f).coerceAtLeast(0f)
                if (width > 0f) {
                    drawRoundRect(
                        color = washColor.copy(alpha = washAlpha),
                        topLeft = Offset(insetPx, 0f),
                        size = Size(width, size.height),
                        cornerRadius = CornerRadius(radiusPx, radiusPx),
                    )
                }
            }
        }
}

/**
 * Quiet hover wash, optional press scale, and hand pointer for compact desktop buttons and pills.
 */
@Composable
internal fun Modifier.desktopButtonHover(
    enabled: Boolean = true,
    cornerRadius: Dp = 999.dp,
    hoverAlpha: Float = 0.10f,
    pressScale: Float = 0.96f,
    interactionSource: MutableInteractionSource? = null,
): Modifier {
    if (!enabled) return this
    val interaction = interactionSource ?: remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val reduceAnimation by PlayerSettings.reduceAnimation.collectAsStateWithLifecycle()
    val light = MaterialTheme.colorScheme.surface.luminance() > 0.5f
    val washColor = if (light) Color.Black else Color.White
    val spec = if (reduceAnimation) snap<Float>() else tween<Float>(HOVER_FADE_MS)
    val washAlpha by animateFloatAsState(
        targetValue = when {
            pressed -> (hoverAlpha * 1.45f).coerceAtMost(0.24f)
            hovered -> hoverAlpha
            else -> 0f
        },
        animationSpec = spec,
        label = "desktopButtonHoverAlpha",
    )
    val scale by animateFloatAsState(
        targetValue = if (pressed) pressScale else 1f,
        animationSpec = if (reduceAnimation) snap() else tween(PRESS_SCALE_MS),
        label = "desktopButtonPressScale",
    )
    return this
        .graphicsLayer {
            scaleX = scale
            scaleY = scale
        }
        .hoverable(interaction)
        .pointerHoverIcon(PointerIcon.Hand)
        .drawWithContent {
            drawContent()
            if (washAlpha > 0.001f) {
                val radiusPx = cornerRadius.toPx()
                drawRoundRect(
                    color = washColor.copy(alpha = washAlpha),
                    cornerRadius = CornerRadius(radiusPx, radiusPx),
                )
            }
        }
}

/**
 * Shared hover interaction and gentle inner-artwork zoom state for shelf and category cards.
 */
@Composable
internal fun rememberDesktopMediaHover(
    enabled: Boolean = true,
    hoverScale: Float = 1.025f,
): Pair<MutableInteractionSource, State<Float>> {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val reduceAnimation by PlayerSettings.reduceAnimation.collectAsStateWithLifecycle()
    val scale = animateFloatAsState(
        targetValue = if (enabled && hovered) hoverScale else 1f,
        animationSpec = if (reduceAnimation) snap() else tween(MEDIA_ZOOM_MS, easing = FastOutSlowInEasing),
        label = "desktopMediaHoverScale",
    )
    return interaction to scale
}

/**
 * Animated 0..1 hover fraction derived from a card's shared [interaction] for draw-phase highlights.
 */
@Composable
internal fun rememberDesktopHoverFraction(
    interaction: MutableInteractionSource,
    enabled: Boolean = true,
): State<Float> {
    val hovered by interaction.collectIsHoveredAsState()
    val reduceAnimation by PlayerSettings.reduceAnimation.collectAsStateWithLifecycle()
    return animateFloatAsState(
        targetValue = if (enabled && hovered) 1f else 0f,
        animationSpec = if (reduceAnimation) snap() else tween(MEDIA_FADE_MS),
        label = "desktopMediaHoverFraction",
    )
}

private const val HOVER_FADE_MS = 120
private const val PRESS_SCALE_MS = 90
private const val MEDIA_ZOOM_MS = 180
private const val MEDIA_FADE_MS = 140
