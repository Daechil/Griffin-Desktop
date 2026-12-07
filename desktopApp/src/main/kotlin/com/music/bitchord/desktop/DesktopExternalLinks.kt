package com.music.bitchord.desktop

import java.awt.Desktop
import java.net.URI

object DesktopExternalLinks {
    /** Puts [text] on the system clipboard. */
    fun copy(text: String): Result<Unit> = runCatching {
        java.awt.Toolkit.getDefaultToolkit().systemClipboard
            .setContents(java.awt.datatransfer.StringSelection(text), null)
    }

    /** Reads plain text from the system clipboard, or null if empty or unreadable. */
    fun paste(): String? = runCatching {
        val clipboard = java.awt.Toolkit.getDefaultToolkit().systemClipboard
        val flavor = java.awt.datatransfer.DataFlavor.stringFlavor
        if (clipboard.isDataFlavorAvailable(flavor)) {
            clipboard.getData(flavor) as? String
        } else {
            null
        }
    }.getOrNull()

    fun open(uri: String): Result<Unit> = runCatching {
        check(Desktop.isDesktopSupported()) { DesktopStrings["d_cannot_open_links", "This desktop environment cannot open links"] }
        Desktop.getDesktop().browse(URI(uri))
    }
}
