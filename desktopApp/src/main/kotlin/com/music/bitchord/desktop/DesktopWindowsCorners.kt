package com.music.bitchord.desktop

import com.sun.jna.Native
import com.sun.jna.Pointer
import com.sun.jna.platform.win32.WinDef.HWND
import com.sun.jna.ptr.IntByReference
import com.sun.jna.win32.StdCallLibrary
import java.awt.Window

/**
 * Applies Windows 11 native DWM rounded corners (same 8px radius as Chrome/Edge),
 * dark immersive frame, and subtle 1px border directly via JNA — works even when the
 * optional native C++ frame DLL is not built, and requires no transparent Swing layer.
 */
internal object DesktopWindowsCorners {

    private const val DWMWA_USE_IMMERSIVE_DARK_MODE = 20
    private const val DWMWA_WINDOW_CORNER_PREFERENCE = 33
    private const val DWMWA_BORDER_COLOR = 34

    private const val DWMWCP_DONOTROUND = 1
    private const val DWMWCP_ROUND = 2

    // Subtle dark-gray 1px Windows 11 frame border (COLORREF = 0x00BBGGRR).
    private const val DARK_BORDER_COLORREF = 0x003D3936

    private interface DwmApi : StdCallLibrary {
        fun DwmSetWindowAttribute(
            hwnd: HWND,
            dwAttribute: Int,
            pvAttribute: Pointer,
            cbAttribute: Int,
        ): Int
    }

    private val dwmApi: DwmApi? by lazy {
        if (!DesktopPlatform.isWindows) null
        else runCatching { Native.load("dwmapi", DwmApi::class.java) }.getOrNull()
    }

    /**
     * Rounds the four corners of [window] on Windows 11 when [rounded] is true,
     * and switches back to square corners when maximized ([rounded] == false),
     * matching Chrome and standard Windows 11 apps.
     */
    fun apply(window: Window, rounded: Boolean): Boolean {
        if (!DesktopPlatform.isWindows) return false
        val api = dwmApi ?: return false
        return runCatching {
            if (!window.isDisplayable) return false
            val pointer = Native.getComponentPointer(window) ?: return false
            val hwnd = HWND(pointer)

            val darkMode = IntByReference(1)
            api.DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, darkMode.pointer, 4)

            val cornerPref = IntByReference(if (rounded) DWMWCP_ROUND else DWMWCP_DONOTROUND)
            val hr = api.DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, cornerPref.pointer, 4)

            val borderColor = IntByReference(DARK_BORDER_COLORREF)
            api.DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, borderColor.pointer, 4)

            hr == 0
        }.getOrDefault(false)
    }
}
