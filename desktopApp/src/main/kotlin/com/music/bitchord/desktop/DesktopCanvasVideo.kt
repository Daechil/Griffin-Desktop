package com.music.bitchord.desktop

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asComposeImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import com.music.bitchord.data.canvas.CanvasArtwork
import com.music.bitchord.data.canvas.CanvasSource
import com.music.bitchord.ui.player.CanvasContentMode
import com.music.bitchord.ui.player.CanvasVideoSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.ColorAlphaType
import org.jetbrains.skia.ImageInfo
import kotlin.math.roundToInt

/**
 * The desktop's decoder behind the shared player's Canvas clip.
 *
 * The phone plays the clip in a silent ExoPlayer on a TextureView; here FFmpeg
 * decodes it into frames that Compose draws. Everything the shared player asks
 * of the clip is answered the same way as on the phone: nothing until a first
 * frame, then a 320ms fade reported through `onCoverChanged`, the aspect once
 * known, frames for the backdrop to re-tint off, the portrait fit, the bottom
 * dissolve, and a pause that keeps the last frame on screen.
 */
@Composable
internal fun DesktopCanvasVideo(spec: CanvasVideoSpec, modifier: Modifier) {
    val canvas = spec.canvas
    var frame by remember(canvas) { mutableStateOf<ImageBitmap?>(null) }
    val bufferRef = remember(canvas) { CanvasFrameBufferRef() }
    val rendered = frame != null
    val running by rememberUpdatedState(spec.isPlaying && !spec.pausedForTransition)
    val reportAspect by rememberUpdatedState(spec.onAspectRatioChanged)
    val reportRendered by rememberUpdatedState(spec.onRenderedChanged)
    val reportFrame by rememberUpdatedState(spec.onFrameCaptured)
    val reportCover by rememberUpdatedState(spec.onCoverChanged)
    val presentationAlpha by rememberUpdatedState(spec.presentationAlpha)

    LaunchedEffect(canvas) {
        // Round and round for as long as the clip is mounted: a canvas is a few
        // seconds long, and the decoder cannot be relied on to rewind an HLS
        // manifest itself, so each pass reopens it.
        var buffers: CanvasFrameBuffers? = null
        var pixels = ByteArray(0)
        try {
            while (isActive) {
                val decoder = DesktopCanvasDecoder()
                val opened = withContext(Dispatchers.IO) {
                    var last: Result<Unit> = Result.failure(IllegalStateException("the clip could not be fetched"))
                    for (candidate in listOfNotNull(canvas.url, canvas.fallbackUrl)) {
                        val source = if (isManifest(candidate)) {
                            candidate
                        } else {
                            DesktopCanvasCache.fileFor(candidate)?.toAbsolutePath()?.toString() ?: continue
                        }
                        last = decoder.open(source)
                        if (last.isSuccess) break
                    }
                    last
                }
                if (opened.isFailure) {
                    DesktopTrackLog.log("canvas: ${opened.exceptionOrNull()?.message}")
                    withContext(NonCancellable + Dispatchers.IO) { decoder.close() }
                    return@LaunchedEffect
                }
                val width = decoder.width
                val height = decoder.height
                if (width <= 0 || height <= 0) {
                    withContext(NonCancellable + Dispatchers.IO) { decoder.close() }
                    return@LaunchedEffect
                }
                reportAspect(width.toFloat() / height)
                val currentBuffers = buffers
                val activeBuffers = if (currentBuffers != null &&
                    currentBuffers.width == width &&
                    currentBuffers.height == height
                ) {
                    currentBuffers
                } else {
                    frame = null
                    bufferRef.current = null
                    currentBuffers?.close()
                    pixels = ByteArray(width * height * 4)
                    CanvasFrameBuffers(width, height).also {
                        buffers = it
                        bufferRef.current = it
                    }
                }
                var shown = 0
                try {
                    while (isActive) {
                        // Paused with the track, or for the length of the sleeve's
                        // collapse: the last frame stays up, nothing is decoded.
                        snapshotFlow { running }.first { it }
                        val started = System.currentTimeMillis()
                        val nextSlot = activeBuffers.nextSlot()
                        val uploaded = withContext(Dispatchers.IO) {
                            decoder.nextFrame(pixels) && activeBuffers.upload(nextSlot, pixels)
                        }
                        if (!uploaded) break
                        shown++
                        frame = activeBuffers.commit(nextSlot)
                        val spent = System.currentTimeMillis() - started
                        delay((decoder.frameIntervalMillis - spent).coerceAtLeast(0L))
                    }
                } finally {
                    withContext(NonCancellable + Dispatchers.IO) { decoder.close() }
                }
                // A pass that drew nothing would spin: reopening cannot fix a clip
                // with no frames in it.
                if (shown == 0) {
                    DesktopTrackLog.log("canvas: the clip decoded no frames; not looping it")
                    return@LaunchedEffect
                }
            }
        } finally {
            frame = null
            bufferRef.current = null
            buffers?.close()
        }
    }

    LaunchedEffect(rendered) { reportRendered(rendered) }

    // One frame once there is one, and then — for a caller re-tinting off the
    // clip — another every so often. Snapshot into an independent bitmap so the
    // backdrop's background readback never touches the recycled display buffers.
    LaunchedEffect(rendered, spec.refreshFrameEveryMs) {
        if (!rendered) return@LaunchedEffect
        bufferRef.current?.snapshotActive()?.let(reportFrame)
        val interval = spec.refreshFrameEveryMs ?: return@LaunchedEffect
        while (isActive) {
            delay(interval)
            bufferRef.current?.snapshotActive()?.let(reportFrame)
        }
    }

    val alpha by animateFloatAsState(
        targetValue = if (rendered) 1f else 0f,
        animationSpec = tween(durationMillis = 320),
        label = "canvasAlpha",
    )
    LaunchedEffect(Unit) {
        snapshotFlow { alpha * presentationAlpha() }.collect { reportCover(it) }
    }
    DisposableEffect(Unit) {
        onDispose {
            reportRendered(false)
            reportCover(0f)
        }
    }

    val bottomFade = spec.bottomFade
    val bottomFadeEndPx = spec.bottomFadeEndPx
    val bottomFadeBrushForHeight = remember(bottomFade, bottomFadeEndPx) {
        var cachedHeight = Float.NaN
        var cachedBrush: Brush? = null
        { height: Float ->
            val existing = cachedBrush
            if (existing != null && cachedHeight == height) {
                existing
            } else {
                val endY = bottomFadeEndPx?.coerceIn(0f, height) ?: height
                Brush.verticalGradient(
                    0f to Color.Black,
                    1f to Color.Transparent,
                    startY = endY * (1f - bottomFade.coerceAtMost(1f)),
                    endY = endY,
                ).also {
                    cachedHeight = height
                    cachedBrush = it
                }
            }
        }
    }
    Canvas(
        modifier = modifier.graphicsLayer {
            this.alpha = alpha * presentationAlpha()
            // Offscreen so the bottom dissolve masks the clip, not what is behind it.
            if (bottomFade > 0.001f) compositingStrategy = CompositingStrategy.Offscreen
        },
    ) {
        val image = frame ?: return@Canvas
        val clipAspect = image.width.toFloat() / image.height
        val viewAspect = size.width / size.height
        val fit = spec.contentMode == CanvasContentMode.FIT_PORTRAIT && clipAspect < 1f
        val (drawWidth, drawHeight) = when {
            fit && clipAspect > viewAspect -> size.width to size.width / clipAspect
            fit -> size.height * clipAspect to size.height
            clipAspect > viewAspect -> size.height * clipAspect to size.height
            else -> size.width to size.width / clipAspect
        }
        val left = (size.width - drawWidth) / 2f
        val top = if (fit && spec.alignPortraitTop) 0f else (size.height - drawHeight) / 2f
        drawImage(
            image = image,
            srcOffset = IntOffset.Zero,
            srcSize = IntSize(image.width, image.height),
            dstOffset = IntOffset(left.roundToInt(), top.roundToInt()),
            dstSize = IntSize(drawWidth.roundToInt(), drawHeight.roundToInt()),
        )
        if (bottomFade > 0.001f) {
            drawRect(
                brush = bottomFadeBrushForHeight(size.height),
                topLeft = Offset.Zero,
                size = size,
                blendMode = BlendMode.DstIn,
            )
        }
    }
}

private class CanvasFrameBufferRef {
    var current: CanvasFrameBuffers? = null
}

/**
 * Reusable double-buffered Skia [Bitmap] pair for Canvas video playback.
 *
 * The decoder uploads into the inactive slot on [Dispatchers.IO] without copying the JVM pixel
 * array, then swaps the active [ImageBitmap] reference on the UI thread so Compose redraws without
 * allocating a new native `SkImage`/`SkBitmap` each frame.
 */
private class CanvasFrameBuffers(
    val width: Int,
    val height: Int,
) {
    private val info = ImageInfo.makeN32(width, height, ColorAlphaType.OPAQUE)
    private val rowBytes = width * 4
    private val bitmaps = Array(2) { Bitmap().apply { allocPixels(info) } }
    private val images = Array(2) { bitmaps[it].asComposeImageBitmap() }
    private var activeSlot = -1

    fun nextSlot(): Int = if (activeSlot == 0) 1 else 0

    fun upload(slot: Int, pixels: ByteArray): Boolean {
        val target = bitmaps[slot]
        if (target.isClosed) return false
        if (!target.installPixels(info, pixels, rowBytes)) return false
        target.notifyPixelsChanged()
        return true
    }

    fun commit(slot: Int): ImageBitmap {
        activeSlot = slot
        return images[slot]
    }

    fun snapshotActive(): ImageBitmap? {
        val slot = activeSlot
        if (slot < 0) return null
        val source = bitmaps[slot]
        if (source.isClosed || source.isEmpty) return null
        val bytes = source.readPixels(info, rowBytes, 0, 0) ?: return null
        val copy = Bitmap()
        if (!copy.allocPixels(info) || !copy.installPixels(info, bytes, rowBytes)) {
            copy.close()
            return null
        }
        copy.setImmutable()
        return copy.asComposeImageBitmap()
    }

    fun close() {
        activeSlot = -1
        for (bitmap in bitmaps) {
            if (!bitmap.isClosed) bitmap.close()
        }
    }
}

/** The desktop's clip, in the shared player's terms. */
internal fun DesktopCanvasArtwork.toShared(): CanvasArtwork = CanvasArtwork(
    url = url,
    fallbackUrl = fallbackUrl,
    title = title,
    artist = artist,
    album = album,
    source = if (source == DesktopCanvasSource.SPOTIFY) CanvasSource.SPOTIFY else CanvasSource.OTHER,
)
