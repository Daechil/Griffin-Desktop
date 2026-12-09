package com.music.bitchord.desktop

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.unit.dp

/**
 * What a card does when the pointer is over it: rises a little, and casts a little more shadow.
 *
 * A desktop app answers the pointer before it is clicked — it is most of what separates one from a
 * page in a browser, and the cards here answered nothing at all. The movement is small on purpose:
 * a shelf of them is a lot of motion if each one leaps.
 *
 * The scale is applied about the card's own centre, so a row of them does not shuffle sideways as
 * one grows, and the shadow is animated with it rather than switched on, which would read as a
 * flicker at the boundary.
 */
@Composable
internal fun Modifier.desktopHoverLift(
    shape: Shape,
    scale: Float = HOVER_SCALE,
    elevation: androidx.compose.ui.unit.Dp = HOVER_ELEVATION,
): Modifier = composed {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val lift by animateFloatAsState(
        targetValue = if (hovered) 1f else 0f,
        animationSpec = tween(HOVER_MS),
        label = "hoverLift",
    )
    val pressFactor by animateFloatAsState(
        targetValue = if (pressed) 1f else 0f,
        animationSpec = tween(PRESS_MS),
        label = "hoverPress",
    )
    this
        .hoverable(interaction)
        .pointerHoverIcon(PointerIcon.Hand)
        .graphicsLayer {
            val grown = (1f + (scale - 1f) * lift) * (1f - 0.01f * pressFactor)
            scaleX = grown
            scaleY = grown
        }
        .shadow(elevation * lift, shape)
}

/** Barely more than a nudge — enough to acknowledge the pointer, not enough to jostle the shelf. */
private const val HOVER_SCALE = 1.02f

private val HOVER_ELEVATION = 12.dp

/** Quick enough to feel like a response rather than an animation. */
private const val HOVER_MS = 140
private const val PRESS_MS = 90


/**
 * A round button's acknowledgement of the pointer: the faintest wash behind the glyph.
 *
 * The toolbar and player buttons were bare clickable boxes, so pointing at one did nothing until it
 * was pressed. On a desktop that reads as a web page. Kept very light — these sit over artwork and
 * a frosted bar, and anything stronger would look like a selected state rather than a hovered one.
 */
@Composable
internal fun Modifier.desktopHoverWash(
    restAlpha: Float = 0f,
    hoverAlpha: Float = WASH_ALPHA,
): Modifier = composed {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val washColor by animateColorAsState(
        targetValue = Color.White.copy(
            alpha = when {
                pressed -> maxOf(hoverAlpha, 0.14f)
                hovered -> hoverAlpha
                else -> restAlpha
            },
        ),
        animationSpec = tween(WASH_MS),
        label = "hoverWash",
    )
    this
        .hoverable(interaction)
        .drawBehind {
            if (washColor.alpha <= 0.001f) return@drawBehind
            drawCircle(
                color = washColor,
                radius = size.minDimension / 2f,
            )
        }
}

private const val WASH_MS = 120
private const val WASH_ALPHA = 0.12f

/**
 * A list row's acknowledgement of the pointer: a faint rounded wash behind the whole row.
 *
 * The sidebar rows answered the pointer only once selected, so pointing at an unselected one did
 * nothing until it was clicked. Apple Music lights a row the moment the cursor enters it; this is
 * that wash, kept lighter than the selected pill so hovering never reads as chosen. It draws its own
 * rounded rect rather than relying on the caller's clip, so it can sit anywhere in the chain.
 */
@Composable
internal fun Modifier.desktopHoverFill(
    corner: androidx.compose.ui.unit.Dp = ROW_HOVER_CORNER,
    alpha: Float = ROW_HOVER_ALPHA,
): Modifier = composed {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val fillColor by animateColorAsState(
        targetValue = when {
            pressed -> Color.White.copy(alpha = maxOf(alpha, 0.11f))
            hovered -> Color.White.copy(alpha = alpha)
            else -> Color.Transparent
        },
        animationSpec = tween(WASH_MS),
        label = "hoverFill",
    )
    this
        .hoverable(interaction)
        .drawBehind {
            if (fillColor.alpha <= 0.001f) return@drawBehind
            val radius = corner.toPx()
            drawRoundRect(
                color = fillColor,
                cornerRadius = androidx.compose.ui.geometry.CornerRadius(radius, radius),
            )
        }
}

private val ROW_HOVER_CORNER = 8.dp
private const val ROW_HOVER_ALPHA = 0.07f
