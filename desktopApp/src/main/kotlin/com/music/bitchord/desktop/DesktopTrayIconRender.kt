package com.music.bitchord.desktop

import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.Data
import org.jetbrains.skia.ImageInfo
import org.jetbrains.skia.Surface
import org.jetbrains.skia.svg.SVGDOM
import java.awt.image.BufferedImage

internal data class RenderedTrayIcon(
    val width: Int,
    val height: Int,
    /** Network-order ARGB bytes (`A, R, G, B` per pixel) matching both AWT & D-Bus SNI pixmaps. */
    val argb: ByteArray,
) {
    fun toBufferedImage(): BufferedImage {
        val image = BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB)
        for (y in 0 until height) {
            for (x in 0 until width) {
                val at = (y * width + x) * 4
                val a = argb[at].toInt() and 0xFF
                val r = argb[at + 1].toInt() and 0xFF
                val g = argb[at + 2].toInt() and 0xFF
                val b = argb[at + 3].toInt() and 0xFF
                image.setRGB(x, y, (a shl 24) or (r shl 16) or (g shl 8) or b)
            }
        }
        return image
    }
}

internal fun renderTraySvg(svg: ByteArray, size: Int): RenderedTrayIcon? = runCatching {
    val dom = SVGDOM(Data.makeFromBytes(svg))
    dom.setContainerSize(size.toFloat(), size.toFloat())
    val surface = Surface.makeRasterN32Premul(size, size)
    // The container size alone does not resize an SVG that declares absolute width and height.
    val intrinsic = dom.root?.width?.value?.takeIf { it > 0f } ?: size.toFloat()
    surface.canvas.scale(size / intrinsic, size / intrinsic)
    dom.render(surface.canvas)
    val bitmap = Bitmap()
    bitmap.allocPixels(ImageInfo.makeN32Premul(size, size))
    if (!surface.readPixels(bitmap, 0, 0)) return@runCatching null
    val bytes = bitmap.readPixels() ?: return@runCatching null

    val argb = ByteArray(size * size * 4)
    for (pixel in 0 until size * size) {
        val at = pixel * 4
        val b = bytes[at]
        val g = bytes[at + 1]
        val r = bytes[at + 2]
        val a = bytes[at + 3]
        argb[at] = a
        argb[at + 1] = r
        argb[at + 2] = g
        argb[at + 3] = b
    }
    RenderedTrayIcon(size, size, argb)
}.getOrNull()
