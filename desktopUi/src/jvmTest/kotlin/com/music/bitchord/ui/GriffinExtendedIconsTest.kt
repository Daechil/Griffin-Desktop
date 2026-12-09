package com.music.bitchord.ui

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.PlaylistAdd
import androidx.compose.material.icons.automirrored.rounded.PlaylistPlay
import androidx.compose.material.icons.automirrored.rounded.QueueMusic
import androidx.compose.material.icons.automirrored.rounded.Sort
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.automirrored.rounded.VolumeDown
import androidx.compose.material.icons.automirrored.rounded.VolumeOff
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.Album
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Bedtime
import androidx.compose.material.icons.rounded.Bluetooth
import androidx.compose.material.icons.rounded.Cached
import androidx.compose.material.icons.rounded.Cast
import androidx.compose.material.icons.rounded.CastConnected
import androidx.compose.material.icons.rounded.ChevronLeft
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.DeleteSweep
import androidx.compose.material.icons.rounded.DirectionsCar
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.DownloadDone
import androidx.compose.material.icons.rounded.DragHandle
import androidx.compose.material.icons.rounded.Earbuds
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Extension
import androidx.compose.material.icons.rounded.FastForward
import androidx.compose.material.icons.rounded.FastRewind
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Fullscreen
import androidx.compose.material.icons.rounded.FullscreenExit
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Headphones
import androidx.compose.material.icons.rounded.HighQuality
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.IosShare
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.LibraryMusic
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material.icons.rounded.ManageAccounts
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.NorthWest
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PhoneAndroid
import androidx.compose.material.icons.rounded.PlayCircle
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.Radio
import androidx.compose.material.icons.rounded.RecordVoiceOver
import androidx.compose.material.icons.rounded.RemoveCircleOutline
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Sort
import androidx.compose.material.icons.rounded.Speaker
import androidx.compose.material.icons.rounded.Storage
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.TextFields
import androidx.compose.material.icons.rounded.ThumbDown
import androidx.compose.material.icons.rounded.ThumbDownOffAlt
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material.icons.rounded.Tv
import androidx.compose.material.icons.rounded.Usb
import androidx.compose.material.icons.rounded.Watch
import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class GriffinExtendedIconsTest {

    @Test
    fun `all 67 extracted Material icons have 24dp bounds, non-empty paths, and expected autoMirror`() {
        val rounded = listOf(
            Icons.Rounded.Album,
            Icons.Rounded.AutoAwesome,
            Icons.Rounded.Bedtime,
            Icons.Rounded.Bluetooth,
            Icons.Rounded.Cached,
            Icons.Rounded.Cast,
            Icons.Rounded.CastConnected,
            Icons.Rounded.ChevronLeft,
            Icons.Rounded.Cloud,
            Icons.Rounded.ContentCopy,
            Icons.Rounded.ContentPaste,
            Icons.Rounded.DeleteSweep,
            Icons.Rounded.DirectionsCar,
            Icons.Rounded.Download,
            Icons.Rounded.DownloadDone,
            Icons.Rounded.DragHandle,
            Icons.Rounded.Earbuds,
            Icons.Rounded.ErrorOutline,
            Icons.Rounded.Extension,
            Icons.Rounded.FastForward,
            Icons.Rounded.FastRewind,
            Icons.Rounded.Folder,
            Icons.Rounded.Fullscreen,
            Icons.Rounded.FullscreenExit,
            Icons.Rounded.GraphicEq,
            Icons.Rounded.Groups,
            Icons.Rounded.Headphones,
            Icons.Rounded.HighQuality,
            Icons.Rounded.History,
            Icons.Rounded.IosShare,
            Icons.Rounded.Key,
            Icons.Rounded.Language,
            Icons.Rounded.LibraryMusic,
            Icons.Rounded.Link,
            Icons.Rounded.LockOpen,
            Icons.Rounded.ManageAccounts,
            Icons.Rounded.MoreHoriz,
            Icons.Rounded.NorthWest,
            Icons.Rounded.Pause,
            Icons.Rounded.PhoneAndroid,
            Icons.Rounded.PlayCircle,
            Icons.Rounded.Public,
            Icons.Rounded.Radio,
            Icons.Rounded.RecordVoiceOver,
            Icons.Rounded.RemoveCircleOutline,
            Icons.Rounded.Schedule,
            Icons.Rounded.Sort,
            Icons.Rounded.Speaker,
            Icons.Rounded.Storage,
            Icons.Rounded.SystemUpdate,
            Icons.Rounded.TextFields,
            Icons.Rounded.ThumbDown,
            Icons.Rounded.ThumbDownOffAlt,
            Icons.Rounded.Translate,
            Icons.Rounded.Tune,
            Icons.Rounded.Tv,
            Icons.Rounded.Usb,
            Icons.Rounded.Watch,
        )
        assertEquals(58, rounded.size)
        rounded.forEach { icon ->
            assertEquals(24.dp, icon.defaultWidth, icon.name)
            assertEquals(24.dp, icon.defaultHeight, icon.name)
            assertTrue(icon.root.size > 0, icon.name)
            assertFalse(icon.autoMirror, icon.name)
        }

        val autoMirrored = listOf(
            Icons.AutoMirrored.Rounded.OpenInNew,
            Icons.AutoMirrored.Rounded.PlaylistAdd,
            Icons.AutoMirrored.Rounded.PlaylistPlay,
            Icons.AutoMirrored.Rounded.QueueMusic,
            Icons.AutoMirrored.Rounded.Sort,
            Icons.AutoMirrored.Rounded.Undo,
            Icons.AutoMirrored.Rounded.VolumeDown,
            Icons.AutoMirrored.Rounded.VolumeOff,
            Icons.AutoMirrored.Rounded.VolumeUp,
        )
        assertEquals(9, autoMirrored.size)
        autoMirrored.forEach { icon ->
            assertEquals(24.dp, icon.defaultWidth, icon.name)
            assertEquals(24.dp, icon.defaultHeight, icon.name)
            assertTrue(icon.root.size > 0, icon.name)
            assertTrue(icon.autoMirror, icon.name)
        }
    }
}
