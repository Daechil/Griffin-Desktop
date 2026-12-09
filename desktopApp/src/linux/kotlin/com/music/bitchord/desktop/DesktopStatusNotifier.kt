package com.music.bitchord.desktop

import com.music.bitchord.desktop.tray.DBusMenu
import org.freedesktop.dbus.DBusPath
import org.freedesktop.dbus.Struct
import org.freedesktop.dbus.annotations.DBusInterfaceName
import org.freedesktop.dbus.annotations.Position
import org.freedesktop.dbus.connections.impl.DBusConnection
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.interfaces.DBusInterface
import org.freedesktop.dbus.interfaces.Properties
import org.freedesktop.dbus.types.UInt32
import org.freedesktop.dbus.types.Variant
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

private const val SNI_INTERFACE = "org.kde.StatusNotifierItem"
private const val SNI_OBJECT_PATH = "/StatusNotifierItem"
private const val SNI_WATCHER_NAME = "org.kde.StatusNotifierWatcher"
private const val SNI_WATCHER_PATH = "/StatusNotifierWatcher"

@DBusInterfaceName(SNI_WATCHER_NAME)
interface StatusNotifierWatcher : DBusInterface {
    fun RegisterStatusNotifierItem(service: String)
}

/** One icon at one size: `(iiay)`. */
class TrayPixmap(
    @JvmField @Position(0) val width: Int,
    @JvmField @Position(1) val height: Int,
    @JvmField @Position(2) val data: ByteArray,
) : Struct()

@DBusInterfaceName(SNI_INTERFACE)
interface StatusNotifierItem : DBusInterface {
    fun Activate(x: Int, y: Int)
    fun SecondaryActivate(x: Int, y: Int)
    fun ContextMenu(x: Int, y: Int)
    fun Scroll(delta: Int, orientation: String)
}

/** Publishes the tray icon and its menu, and keeps both in step with playback (Linux SNI). */
internal class DesktopStatusNotifierController(
    private val onActivate: () -> Unit,
    private val onPlayPause: () -> Unit,
) {
    private val lock = Any()
    private var worker: ExecutorService? = null

    private fun worker(): ExecutorService = synchronized(lock) {
        worker?.takeIf { !it.isShutdown } ?: Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "BitChord-Tray").apply { isDaemon = true }
        }.also { worker = it }
    }

    private var connection: DBusConnection? = null
    private var started = false
    private var nowPlaying: String? = null
    private var playing = false
    private var iconPixmaps: List<TrayPixmap> = emptyList()

    fun setIcon(svg: ByteArray) {
        if (!DesktopPlatform.isLinux) {
            DesktopAwtTray.setIcon(renderTraySvg(svg, AWT_ICON_SIZE)?.toBufferedImage())
            return
        }
        val rendered = ICON_SIZES.mapNotNull { size ->
            renderTraySvg(svg, size)?.let { TrayPixmap(it.width, it.height, it.argb) }
        }
        if (rendered.isEmpty()) return
        synchronized(lock) { iconPixmaps = rendered }
        publishProperties()
    }

    fun start() {
        if (!DesktopPlatform.isLinux) {
            DesktopAwtTray.start(onActivate)
            return
        }
        if (synchronized(lock) { started }) return
        synchronized(lock) { started = true }
        worker().execute {
            runCatching {
                val bus = DBusConnectionBuilder.forSessionBus().withShared(false).build()
                bus.exportObject(SNI_OBJECT_PATH, ExportedItem(this))
                bus.exportObject(DesktopTrayMenu.OBJECT_PATH, DesktopTrayMenuDbus.exported())
                DesktopTrayMenu.onLayoutChanged { revision -> announceMenu(revision) }
                val watcher = bus.getRemoteObject(
                    SNI_WATCHER_NAME,
                    SNI_WATCHER_PATH,
                    StatusNotifierWatcher::class.java,
                )
                watcher.RegisterStatusNotifierItem(bus.uniqueName)
                synchronized(lock) { connection = bus }
            }.onFailure { failure ->
                synchronized(lock) {
                    connection?.close()
                    connection = null
                    started = false
                }
                DesktopTrackLog.log(
                    buildString {
                        append("tray unavailable: ")
                        append(failure::class.java.simpleName)
                        append(": ")
                        append(failure.message ?: "no message")
                        var cause = failure.cause
                        while (cause != null) {
                            append(" | caused by ")
                            append(cause::class.java.simpleName)
                            append(": ")
                            append(cause.message ?: "no message")
                            cause = cause.cause
                        }
                    },
                )
            }
        }
    }

    fun stop() {
        if (!DesktopPlatform.isLinux) {
            DesktopAwtTray.stop()
            return
        }
        val bus = synchronized(lock) {
            started = false
            val current = connection
            connection = null
            current
        }
        runCatching { bus?.close() }
        synchronized(lock) {
            worker?.shutdownNow()
            worker = null
        }
    }

    fun update(title: String?, isPlaying: Boolean) {
        if (!DesktopPlatform.isLinux) {
            DesktopAwtTray.update(title, isPlaying)
            return
        }
        val changed = synchronized(lock) {
            val was = nowPlaying to playing
            nowPlaying = title
            playing = isPlaying
            was != (title to isPlaying)
        }
        if (!changed) return
        publishProperties()
    }

    private fun publishProperties() {
        val bus = synchronized(lock) { connection } ?: return
        val runner = synchronized(lock) { worker } ?: return
        runner.execute {
            runCatching {
                bus.sendMessage(
                    Properties.PropertiesChanged(
                        SNI_OBJECT_PATH,
                        SNI_INTERFACE,
                        itemProperties(),
                        emptyList(),
                    ),
                )
            }.onFailure { DesktopTrackLog.log("tray update failed: ${it.message}") }
        }
    }

    private fun announceMenu(revision: Int) {
        val bus = synchronized(lock) { connection } ?: return
        val runner = synchronized(lock) { worker } ?: return
        runner.execute {
            runCatching {
                bus.sendMessage(
                    DBusMenu.LayoutUpdated(
                        DesktopTrayMenu.OBJECT_PATH,
                        UInt32(revision.toLong()),
                        DesktopTrayMenu.ROOT,
                    ),
                )
            }.onFailure { DesktopTrackLog.log("tray menu update failed: ${it.message}") }
        }
    }

    private fun icons(): List<TrayPixmap> = synchronized(lock) { iconPixmaps }

    private fun tooltipTitle(): String = synchronized(lock) { nowPlaying } ?: "Griffin"

    private fun itemProperties(): Map<String, Variant<*>> = mapOf(
        "Category" to Variant("ApplicationStatus"),
        "Id" to Variant("bitchord"),
        "Title" to Variant("Griffin"),
        "Status" to Variant("Active"),
        "IconName" to Variant(if (icons().isEmpty()) "multimedia-player" else ""),
        "IconPixmap" to Variant(icons(), "a(iiay)"),
        "ToolTip" to Variant(ToolTip("", icons(), "Griffin", tooltipTitle())),
        "Menu" to Variant(DBusPath(DesktopTrayMenu.OBJECT_PATH), "o"),
        "ItemIsMenu" to Variant(false),
    )

    class ToolTip(
        @JvmField @Position(0) val iconName: String,
        @JvmField @Position(1) val iconPixmap: List<TrayPixmap>,
        @JvmField @Position(2) val title: String,
        @JvmField @Position(3) val description: String,
    ) : Struct()

    private class ExportedItem(
        private val owner: DesktopStatusNotifierController,
    ) : StatusNotifierItem, Properties {
        override fun getObjectPath(): String = SNI_OBJECT_PATH
        override fun Activate(x: Int, y: Int) = owner.onActivate()
        override fun SecondaryActivate(x: Int, y: Int) = owner.onPlayPause()
        override fun ContextMenu(x: Int, y: Int) = Unit
        override fun Scroll(delta: Int, orientation: String) = Unit

        @Suppress("UNCHECKED_CAST")
        override fun <A : Any?> Get(interfaceName: String, property: String): A =
            owner.itemProperties()[property] as A

        override fun GetAll(interfaceName: String): Map<String, Variant<*>> = owner.itemProperties()
        override fun <A : Any?> Set(interfaceName: String, property: String, value: A) = Unit
    }

    private companion object {
        const val AWT_ICON_SIZE = 32
        val ICON_SIZES = listOf(22, 32, 48)
    }
}
