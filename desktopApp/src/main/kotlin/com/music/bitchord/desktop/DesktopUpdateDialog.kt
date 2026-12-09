package com.music.bitchord.desktop

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

private const val AUTO_APPLY_SECONDS = 5

/** Follows [DesktopSelfUpdater]; draws nothing while it is closed or has nothing to say. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DesktopUpdateDialog(
    onApplyNow: () -> Unit,
    isPlaying: Boolean = false,
    windowMinimized: Boolean = false,
) {
    val open by DesktopSelfUpdater.dialogOpen.collectAsState()
    val state by DesktopSelfUpdater.state.collectAsState()
    val deferred by DesktopSelfUpdater.deferredVersion.collectAsState()
    val windowVisible by DesktopWindowVisibility.visible.collectAsState()
    if (!open) return

    when (val current = state) {
        is DesktopSelfUpdater.State.Available -> {
            val info = current.info
            UpdateAlert(
                title = DesktopStrings["d_update_available", "Update available"],
                body = summary(info),
                onDismiss = { DesktopSelfUpdater.later(info.version) },
                confirm = if (DesktopSelfUpdater.installModeFor(info) != DesktopSelfUpdater.InstallMode.BROWSER_ONLY) {
                    DesktopStrings["d_update_download_apply", "Download and install"]
                } else {
                    DesktopStrings["d_download", "Download"]
                },
                onConfirm = { DesktopSelfUpdater.startDownload(info) },
                dismiss = DesktopStrings["d_later", "Later"],
            )
        }

        is DesktopSelfUpdater.State.Downloading -> AlertDialog(
            onDismissRequest = DesktopSelfUpdater::hideDialog,
            title = { Text(versionTitle(current.info)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    current.info.notes?.takeIf { it.isNotBlank() }?.let {
                        Text(it.take(300), maxLines = 6, overflow = TextOverflow.Ellipsis)
                    }
                    val fraction = current.fraction
                    if (fraction == null) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    } else {
                        LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                    }
                    Text(progressText(current), style = MaterialTheme.typography.bodySmall)
                }
            },
            confirmButton = {
                TextButton(onClick = DesktopSelfUpdater::hideDialog) {
                    Text(DesktopStrings["d_update_background", "Download in background"])
                }
            },
            dismissButton = {
                TextButton(onClick = DesktopSelfUpdater::cancelDownload) {
                    Text(DesktopStrings["cancel", "Cancel"])
                }
            },
        )

        is DesktopSelfUpdater.State.Ready -> {
            val info = current.info
            val msi = current.installMode == DesktopSelfUpdater.InstallMode.WINDOWS_MSI
            // Never restart under music, or out of sight.
            val countingDown = windowVisible && !windowMinimized && !isPlaying && msi &&
                current.autoApplyEligible && deferred != info.version
            var secondsLeft by remember(current.file) { mutableStateOf(AUTO_APPLY_SECONDS) }
            if (countingDown) {
                LaunchedEffect(current.file, countingDown) {
                    secondsLeft = AUTO_APPLY_SECONDS
                    while (secondsLeft > 0) {
                        delay(1_000)
                        secondsLeft--
                    }
                    onApplyNow()
                }
            }
            UpdateAlert(
                title = versionTitle(info),
                body = if (countingDown) {
                    DesktopStrings.format(
                        "d_update_countdown", secondsLeft,
                        fallback = "Installing and restarting in %1\$d s",
                    )
                } else {
                    DesktopStrings["d_update_ready", "The update is downloaded and ready to install."]
                },
                onDismiss = { DesktopSelfUpdater.later(info.version) },
                confirm = when {
                    countingDown -> DesktopStrings["d_update_apply_now", "Install now"]
                    msi -> DesktopStrings["d_update_install_restart", "Install and restart"]
                    else -> DesktopStrings["d_update_open_installer", "Open installer"]
                },
                onConfirm = onApplyNow,
                dismiss = DesktopStrings["d_later", "Later"],
            )
        }

        is DesktopSelfUpdater.State.Applying -> AlertDialog(
            onDismissRequest = {},
            title = { Text(versionTitle(current.info)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(DesktopStrings["d_update_applying", "Applying the update..."])
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            },
            confirmButton = {},
        )

        is DesktopSelfUpdater.State.Failed -> {
            val info = current.info
            AlertDialog(
                onDismissRequest = DesktopSelfUpdater::hideDialog,
                title = { Text(DesktopStrings["d_update_failed_title", "Update failed"]) },
                text = { Text(current.message) },
                confirmButton = {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        TextButton(onClick = {
                            if (info == null) {
                                DesktopSelfUpdater.checkAndAutoDownload(manual = true)
                            } else {
                                DesktopSelfUpdater.startDownload(info)
                            }
                        }) { Text(DesktopStrings["d_update_retry", "Try again"]) }
                        TextButton(onClick = {
                            DesktopSelfUpdater.openInBrowser(info)
                            DesktopSelfUpdater.hideDialog()
                        }) { Text(DesktopStrings["d_update_browser", "Get it in the browser"]) }
                    }
                },
                dismissButton = {
                    TextButton(onClick = DesktopSelfUpdater::hideDialog) {
                        Text(DesktopStrings["close", "Close"])
                    }
                },
            )
        }

        DesktopSelfUpdater.State.Checking -> AlertDialog(
            onDismissRequest = DesktopSelfUpdater::hideDialog,
            title = { Text(DesktopStrings["d_update_check", "Check for updates"]) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(DesktopStrings["d_update_checking", "Checking..."])
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            },
            confirmButton = {
                TextButton(onClick = DesktopSelfUpdater::hideDialog) {
                    Text(DesktopStrings["close", "Close"])
                }
            },
        )

        DesktopSelfUpdater.State.Idle,
        is DesktopSelfUpdater.State.UpToDate,
        -> Unit
    }
}

@Composable
private fun UpdateAlert(
    title: String,
    body: String,
    onDismiss: () -> Unit,
    confirm: String,
    onConfirm: () -> Unit,
    dismiss: String,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Box(Modifier.heightIn(max = 280.dp).verticalScroll(rememberScrollState())) {
                Text(body)
            }
        },
        confirmButton = { TextButton(onClick = onConfirm) { Text(confirm) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(dismiss) } },
    )
}

private fun versionTitle(info: DesktopUpdateChecker.UpdateInfo): String =
    DesktopStrings.format("d_update_version_title", info.version, fallback = "Griffin %1\$s")

private fun summary(info: DesktopUpdateChecker.UpdateInfo): String {
    val lead = DesktopStrings.format(
        "d_update_body", info.version, DesktopUpdateChecker.currentVersion,
        fallback = "Griffin %1\$s is out — you have %2\$s.",
    )
    val notes = info.notes?.trim()?.takeIf { it.isNotEmpty() } ?: return lead
    val shown = if (notes.length <= 1600) {
        notes
    } else {
        val cut = notes.take(1600)
        val lineEnd = cut.lastIndexOf('\n')
        (if (lineEnd > 800) cut.substring(0, lineEnd) else cut).trimEnd() + "\n…"
    }
    return "$lead\n\n$shown"
}

private fun progressText(state: DesktopSelfUpdater.State.Downloading): String {
    fun megabytes(bytes: Long) = "%.1f MB".format(bytes / (1024.0 * 1024.0))
    val total = state.totalBytes ?: return megabytes(state.downloadedBytes)
    val percent = ((state.fraction ?: 0f) * 100).toInt()
    return "${megabytes(state.downloadedBytes)} / ${megabytes(total)} · $percent%"
}

/** The settings row's one-line status. */
internal fun updateStatusText(state: DesktopSelfUpdater.State): String {
    val current = DesktopStrings.format(
        "d_update_current", DesktopUpdateChecker.currentVersion,
        fallback = "Current version %1\$s",
    )
    val status = when (state) {
        DesktopSelfUpdater.State.Idle -> null
        DesktopSelfUpdater.State.Checking -> DesktopStrings["d_update_checking", "Checking..."]
        is DesktopSelfUpdater.State.UpToDate -> DesktopStrings["d_update_latest", "Up to date"]
        is DesktopSelfUpdater.State.Available -> DesktopStrings.format(
            "d_update_status_available", state.info.version, fallback = "%1\$s is available",
        )
        is DesktopSelfUpdater.State.Downloading -> DesktopStrings.format(
            "d_update_status_downloading", ((state.fraction ?: 0f) * 100).toInt(),
            fallback = "Downloading %1\$d%%",
        )
        is DesktopSelfUpdater.State.Ready -> DesktopStrings.format(
            "d_update_status_ready", state.info.version, fallback = "%1\$s is ready to install",
        )
        is DesktopSelfUpdater.State.Applying -> DesktopStrings["d_update_applying", "Applying the update..."]
        is DesktopSelfUpdater.State.Failed -> state.message
    }
    return if (status == null) current else "$current · $status"
}
