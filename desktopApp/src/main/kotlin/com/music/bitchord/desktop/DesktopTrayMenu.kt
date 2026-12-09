package com.music.bitchord.desktop

import java.awt.EventQueue

/** The tray menu, described rather than drawn. */
internal object DesktopTrayMenu {

    /** The root's id in the protocol; every real entry hangs off it. */
    private const val ROOT_ID = 0

    private const val ID_NOW_PLAYING = 1
    private const val ID_SEPARATOR_TOP = 2
    private const val ID_PLAY_PAUSE = 3
    private const val ID_NEXT = 4
    private const val ID_PREVIOUS = 5
    private const val ID_SEPARATOR_MIDDLE = 6
    private const val ID_OPEN_PLAYER = 7
    private const val ID_SETTINGS = 8
    private const val ID_SEPARATOR_BOTTOM = 9
    private const val ID_QUIT = 10

    private val lock = Any()

    private var nowPlaying: String? = null
    private var songTitle: String? = null
    private var songArtist: String? = null
    private var artworkUrl: String? = null
    private var isPlaying = false
    private var revision = 1

    internal data class TraySnapshot(
        val songTitle: String?,
        val songArtist: String?,
        val artworkUrl: String?,
        val isPlaying: Boolean,
        val onPlayPause: () -> Unit,
        val onNext: () -> Unit,
        val onPrevious: () -> Unit,
        val onOpenPlayer: () -> Unit,
        val onOpenSettings: () -> Unit,
        val onQuit: () -> Unit,
    )

    private var playPause: () -> Unit = {}
    private var next: () -> Unit = {}
    private var previous: () -> Unit = {}
    private var openPlayer: () -> Unit = {}
    private var openSettings: () -> Unit = {}
    private var quit: () -> Unit = {}

    /** Told to the host so it knows the menu it holds has gone stale. */
    private var onLayoutChanged: (Int) -> Unit = {}

    fun bind(
        onPlayPause: () -> Unit,
        onNext: () -> Unit,
        onPrevious: () -> Unit,
        onOpenPlayer: () -> Unit,
        onOpenSettings: () -> Unit,
        onQuit: () -> Unit,
    ) = synchronized(lock) {
        playPause = onPlayPause
        next = onNext
        previous = onPrevious
        openPlayer = onOpenPlayer
        openSettings = onOpenSettings
        quit = onQuit
    }

    fun onLayoutChanged(listener: (Int) -> Unit) = synchronized(lock) { onLayoutChanged = listener }

    /** Keeps the menu's text in step with playback; silent when nothing moved. */
    fun publish(
        title: String?,
        playing: Boolean,
        songTitle: String? = null,
        songArtist: String? = null,
        artworkUrl: String? = null,
    ) {
        val resolvedTitle = songTitle ?: title?.substringBefore(" — ")?.takeIf { it.isNotBlank() }
        val resolvedArtist = songArtist ?: title?.substringAfter(" — ", "")?.takeIf { it.isNotBlank() }
        val next = synchronized(lock) {
            if (title == nowPlaying &&
                playing == isPlaying &&
                resolvedTitle == this.songTitle &&
                resolvedArtist == this.songArtist &&
                artworkUrl == this.artworkUrl
            ) return
            nowPlaying = title
            this.songTitle = resolvedTitle
            this.songArtist = resolvedArtist
            this.artworkUrl = artworkUrl
            isPlaying = playing
            ++revision
        }
        onLayoutChanged(next)
    }

    fun snapshot(): TraySnapshot = synchronized(lock) {
        TraySnapshot(
            songTitle = songTitle,
            songArtist = songArtist,
            artworkUrl = artworkUrl,
            isPlaying = isPlaying,
            onPlayPause = playPause,
            onNext = next,
            onPrevious = previous,
            onOpenPlayer = openPlayer,
            onOpenSettings = openSettings,
            onQuit = quit,
        )
    }

    fun revision(): Int = synchronized(lock) { revision }

    /** The menu as it stands. */
    internal fun entries(): List<Entry> = synchronized(lock) {
        buildList {
            nowPlaying?.let { playing ->
                add(Entry(ID_NOW_PLAYING, label = playing, enabled = false))
                add(Entry(ID_SEPARATOR_TOP, separator = true))
            }
            add(
                Entry(
                    ID_PLAY_PAUSE,
                    label = if (isPlaying) DesktopStrings["pause", "Pause"] else DesktopStrings["play", "Play"],
                    icon = if (isPlaying) "media-playback-pause" else "media-playback-start",
                    action = playPause,
                ),
            )
            add(Entry(ID_NEXT, label = DesktopStrings["widget_next", "Next"], icon = "media-skip-forward", action = next))
            add(Entry(ID_PREVIOUS, label = DesktopStrings["widget_previous", "Previous"], icon = "media-skip-backward", action = previous))
            add(Entry(ID_SEPARATOR_MIDDLE, separator = true))
            add(Entry(ID_OPEN_PLAYER, label = DesktopStrings["widget_open_bitchord", "Open BitChord"], icon = "media-playback-start", action = openPlayer))
            add(Entry(ID_SETTINGS, label = DesktopStrings["settings", "Settings"], icon = "preferences-system", action = openSettings))
            add(Entry(ID_SEPARATOR_BOTTOM, separator = true))
            add(Entry(ID_QUIT, label = DesktopStrings["d_quit_bitchord", "Quit BitChord"], icon = "application-exit", action = quit))
        }
    }

    /** The same menu, as AWT's own widgets. */
    fun awtPopup(): java.awt.PopupMenu = java.awt.PopupMenu().apply {
        entries().forEach { entry ->
            if (entry.separator) {
                addSeparator()
            } else {
                add(
                    java.awt.MenuItem(entry.label).apply {
                        isEnabled = entry.enabled
                        val action = entry.action
                        if (entry.enabled) addActionListener { EventQueue.invokeLater(action) }
                    },
                )
            }
        }
    }

    /** Runs whatever the clicked entry does, on the toolkit's own thread. */
    internal fun activate(id: Int) {
        val action = entries().firstOrNull { it.id == id }?.action ?: return
        EventQueue.invokeLater(action)
    }

    internal data class Entry(
        val id: Int,
        val label: String = "",
        val separator: Boolean = false,
        val enabled: Boolean = true,
        val icon: String? = null,
        val action: (() -> Unit)? = null,
    )

    /** Where the menu is exported, and what the tray icon points at. */
    const val OBJECT_PATH = "/MenuBar"

    /** The root's id, for the host's benefit when the layout changes. */
    const val ROOT = ROOT_ID
}
