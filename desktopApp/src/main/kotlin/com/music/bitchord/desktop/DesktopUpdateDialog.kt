package com.music.bitchord.desktop

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.music.bitchord.ui.icons.BitChordIcons
import kotlinx.coroutines.delay

private const val AUTO_APPLY_SECONDS = 5
private val VERSION_HEADER_PATTERN = Regex("^##\\s+v?\\d+\\..*")
private val HEADING_PATTERN = Regex("^(#{2,4})\\s+(.+)$")
private val HORIZONTAL_RULE_PATTERN = Regex("^[-*_]{3,}$")

internal sealed interface ReleaseNoteLine {
    data class Lead(val text: String) : ReleaseNoteLine
    data class Heading(val text: String) : ReleaseNoteLine
    data class Bullet(val text: String) : ReleaseNoteLine
    data class Paragraph(val text: String) : ReleaseNoteLine
}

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
            val lead = DesktopStrings.format(
                "d_update_body", info.version, DesktopUpdateChecker.currentVersion,
                fallback = "Griffin %1\$s is out — you have %2\$s.",
            )
            val confirmLabel = if (DesktopSelfUpdater.installModeFor(info) != DesktopSelfUpdater.InstallMode.BROWSER_ONLY) {
                DesktopStrings["d_update_download_apply", "Download and install"]
            } else {
                DesktopStrings["d_download", "Download"]
            }
            UpdateDialogShell(
                icon = Icons.Rounded.SystemUpdate,
                title = DesktopStrings["d_update_available", "Update available"],
                badgeText = versionRangeLabel(info.version),
                onDismiss = { DesktopSelfUpdater.later(info.version) },
                onClose = { DesktopSelfUpdater.later(info.version) },
                actions = {
                    UpdateGhostButton(
                        label = DesktopStrings["d_later", "Later"],
                        onClick = { DesktopSelfUpdater.later(info.version) },
                    )
                    UpdatePrimaryButton(
                        label = confirmLabel,
                        onClick = { DesktopSelfUpdater.startDownload(info) },
                    )
                },
            ) {
                Text(lead, color = DesktopTextSecondary, style = MaterialTheme.typography.bodyMedium)
                info.notes?.takeIf { it.isNotBlank() }?.let { notes ->
                    UpdateReleaseNotes(notes = notes, maxHeight = 220.dp)
                }
            }
        }

        is DesktopSelfUpdater.State.Downloading -> {
            UpdateDialogShell(
                icon = BitChordIcons.Download,
                title = versionTitle(current.info),
                badgeText = versionRangeLabel(current.info.version),
                onDismiss = DesktopSelfUpdater::hideDialog,
                onClose = DesktopSelfUpdater::hideDialog,
                actions = {
                    UpdateGhostButton(
                        label = DesktopStrings["cancel", "Cancel"],
                        onClick = DesktopSelfUpdater::cancelDownload,
                    )
                    UpdatePrimaryButton(
                        label = DesktopStrings["d_update_background", "Download in background"],
                        onClick = DesktopSelfUpdater::hideDialog,
                    )
                },
            ) {
                current.info.notes?.takeIf { it.isNotBlank() }?.let { notes ->
                    UpdateReleaseNotes(notes = notes, maxHeight = 116.dp, maxLines = 4)
                }
                val progressShape = RoundedCornerShape(999.dp)
                val fraction = current.fraction
                if (fraction == null) {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth().height(5.dp).clip(progressShape),
                        color = DesktopAccent,
                        trackColor = Color.White.copy(alpha = 0.12f),
                    )
                } else {
                    LinearProgressIndicator(
                        progress = { fraction },
                        modifier = Modifier.fillMaxWidth().height(5.dp).clip(progressShape),
                        color = DesktopAccent,
                        trackColor = Color.White.copy(alpha = 0.12f),
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = downloadSizeText(current),
                        style = MaterialTheme.typography.bodySmall,
                        color = DesktopTextSecondary,
                    )
                    current.totalBytes?.let {
                        val percent = ((current.fraction ?: 0f) * 100).toInt()
                        Text(
                            text = "$percent%",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                        )
                    }
                }
            }
        }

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
            val confirmLabel = when {
                countingDown -> DesktopStrings["d_update_apply_now", "Install now"]
                msi -> DesktopStrings["d_update_install_restart", "Install and restart"]
                else -> DesktopStrings["d_update_open_installer", "Open installer"]
            }
            UpdateDialogShell(
                icon = BitChordIcons.Check,
                title = versionTitle(info),
                badgeText = versionRangeLabel(info.version),
                onDismiss = { DesktopSelfUpdater.later(info.version) },
                onClose = { DesktopSelfUpdater.later(info.version) },
                actions = {
                    UpdateSecondaryButton(
                        label = DesktopStrings["d_later", "Later"],
                        onClick = { DesktopSelfUpdater.later(info.version) },
                    )
                    UpdatePrimaryButton(
                        label = confirmLabel,
                        onClick = onApplyNow,
                    )
                },
            ) {
                if (countingDown) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .desktopCardInset(RoundedCornerShape(DesktopRadiusMd))
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = DesktopStrings.format(
                                "d_update_countdown", secondsLeft,
                                fallback = "Installing and restarting in %1\$d s",
                            ),
                            color = Color.White,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        LinearProgressIndicator(
                            progress = { secondsLeft.toFloat() / AUTO_APPLY_SECONDS.toFloat() },
                            modifier = Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(999.dp)),
                            color = DesktopAccent,
                            trackColor = Color.White.copy(alpha = 0.12f),
                        )
                    }
                } else {
                    Text(
                        text = DesktopStrings["d_update_ready", "The update is downloaded and ready to install."],
                        color = DesktopTextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }

        is DesktopSelfUpdater.State.Applying -> UpdateDialogShell(
            icon = BitChordIcons.Download,
            title = versionTitle(current.info),
            onDismiss = {},
            onClose = null,
            actions = null,
        ) {
            Text(
                text = DesktopStrings["d_update_applying", "Applying the update..."],
                color = DesktopTextSecondary,
                style = MaterialTheme.typography.bodyMedium,
            )
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(999.dp)),
                color = DesktopAccent,
                trackColor = Color.White.copy(alpha = 0.12f),
            )
            Spacer(Modifier.height(6.dp))
        }

        is DesktopSelfUpdater.State.Failed -> {
            val info = current.info
            val errorShape = RoundedCornerShape(DesktopRadiusMd)
            UpdateDialogShell(
                icon = Icons.Rounded.ErrorOutline,
                iconTint = DesktopDestructive,
                iconContainerFill = DesktopDestructive.copy(alpha = 0.14f),
                iconContainerBorder = DesktopDestructive.copy(alpha = 0.30f),
                title = DesktopStrings["d_update_failed_title", "Update failed"],
                onDismiss = DesktopSelfUpdater::hideDialog,
                onClose = DesktopSelfUpdater::hideDialog,
                actions = {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        UpdateGhostButton(
                            label = DesktopStrings["close", "Close"],
                            onClick = DesktopSelfUpdater::hideDialog,
                        )
                        UpdateSecondaryButton(
                            label = DesktopStrings["d_update_browser", "Get it in the browser"],
                            onClick = {
                                DesktopSelfUpdater.openInBrowser(info)
                                DesktopSelfUpdater.hideDialog()
                            },
                        )
                        UpdatePrimaryButton(
                            label = DesktopStrings["d_update_retry", "Try again"],
                            onClick = {
                                if (info == null) {
                                    DesktopSelfUpdater.checkAndAutoDownload(manual = true)
                                } else {
                                    DesktopSelfUpdater.startDownload(info)
                                }
                            },
                        )
                    }
                },
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(errorShape)
                        .background(DesktopDestructive.copy(alpha = 0.10f))
                        .border(0.5.dp, DesktopDestructive.copy(alpha = 0.28f), errorShape)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                ) {
                    Text(
                        text = current.message,
                        color = Color.White.copy(alpha = 0.92f),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }

        DesktopSelfUpdater.State.Checking -> UpdateDialogShell(
            icon = Icons.Rounded.SystemUpdate,
            title = DesktopStrings["d_update_check", "Check for updates"],
            onDismiss = DesktopSelfUpdater::hideDialog,
            onClose = DesktopSelfUpdater::hideDialog,
            actions = {
                UpdateSecondaryButton(
                    label = DesktopStrings["close", "Close"],
                    onClick = DesktopSelfUpdater::hideDialog,
                )
            },
        ) {
            Text(
                text = DesktopStrings["d_update_checking", "Checking..."],
                color = DesktopTextSecondary,
                style = MaterialTheme.typography.bodyMedium,
            )
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(999.dp)),
                color = DesktopAccent,
                trackColor = Color.White.copy(alpha = 0.12f),
            )
        }

        DesktopSelfUpdater.State.Idle,
        is DesktopSelfUpdater.State.UpToDate,
        -> Unit
    }
}

@Composable
private fun UpdateDialogShell(
    icon: ImageVector,
    title: String,
    onDismiss: () -> Unit,
    onClose: (() -> Unit)?,
    actions: (@Composable () -> Unit)?,
    badgeText: String? = null,
    iconTint: Color = Color.White,
    iconContainerFill: Color = DesktopCardInsetFill,
    iconContainerBorder: Color = DesktopCardEdge,
    content: @Composable ColumnScope.() -> Unit,
) {
    DesktopDialogPanel(onDismiss = onDismiss, maxWidth = 460, popup = true) {
        UpdateDialogHeader(
            icon = icon,
            iconTint = iconTint,
            iconContainerFill = iconContainerFill,
            iconContainerBorder = iconContainerBorder,
            title = title,
            badgeText = badgeText,
            onClose = onClose,
        )
        Column(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 22.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            content = content,
        )
        if (actions != null) {
            Spacer(Modifier.height(16.dp))
            HorizontalDivider(thickness = 0.5.dp, color = DesktopCardEdge)
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                actions()
            }
        } else {
            Spacer(Modifier.height(18.dp))
        }
    }
}

@Composable
private fun UpdateDialogHeader(
    icon: ImageVector,
    iconTint: Color,
    iconContainerFill: Color,
    iconContainerBorder: Color,
    title: String,
    badgeText: String?,
    onClose: (() -> Unit)?,
) {
    val badgeShape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 22.dp, end = 16.dp, top = 20.dp, bottom = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(38.dp)
                .clip(badgeShape)
                .background(iconContainerFill)
                .border(0.5.dp, iconContainerBorder, badgeShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(20.dp))
        }
        Spacer(Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = Color.White,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            badgeText?.let {
                Text(
                    text = it,
                    style = MaterialTheme.typography.labelSmall,
                    color = DesktopTextSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        onClose?.let { closeAction ->
            Spacer(Modifier.width(8.dp))
            UpdateCloseButton(onClick = closeAction)
        }
    }
}

@Composable
private fun UpdateCloseButton(onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val bg by animateColorAsState(
        targetValue = when {
            pressed -> Color.White.copy(alpha = 0.16f)
            hovered -> Color.White.copy(alpha = 0.10f)
            else -> Color.Transparent
        },
        animationSpec = tween(120),
        label = "updateCloseBg",
    )
    Box(
        modifier = Modifier
            .size(32.dp)
            .clip(CircleShape)
            .background(bg)
            .hoverable(interaction)
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(interactionSource = interaction, indication = null, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = Icons.Rounded.Close,
            contentDescription = DesktopStrings["close", "Close"],
            tint = if (hovered) Color.White else DesktopTextSecondary,
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun UpdatePrimaryButton(label: String, onClick: () -> Unit) {
    UpdateActionButton(
        label = label,
        restFill = DesktopAccent,
        hoverFill = Color.White.copy(alpha = 0.88f),
        pressFill = Color.White.copy(alpha = 0.78f),
        textColor = Color.Black,
        hoverTextColor = Color.Black,
        fontWeight = FontWeight.SemiBold,
        borderColor = null,
        onClick = onClick,
    )
}

@Composable
private fun UpdateSecondaryButton(label: String, onClick: () -> Unit) {
    UpdateActionButton(
        label = label,
        restFill = Color.White.copy(alpha = 0.08f),
        hoverFill = Color.White.copy(alpha = 0.14f),
        pressFill = Color.White.copy(alpha = 0.18f),
        textColor = Color.White,
        hoverTextColor = Color.White,
        fontWeight = FontWeight.Medium,
        borderColor = DesktopCardEdge,
        onClick = onClick,
    )
}

@Composable
private fun UpdateGhostButton(label: String, onClick: () -> Unit) {
    UpdateActionButton(
        label = label,
        restFill = Color.Transparent,
        hoverFill = Color.White.copy(alpha = 0.08f),
        pressFill = Color.White.copy(alpha = 0.12f),
        textColor = DesktopTextSecondary,
        hoverTextColor = Color.White,
        fontWeight = FontWeight.Medium,
        borderColor = null,
        onClick = onClick,
    )
}

@Composable
private fun UpdateActionButton(
    label: String,
    restFill: Color,
    hoverFill: Color,
    pressFill: Color,
    textColor: Color,
    hoverTextColor: Color,
    fontWeight: FontWeight,
    borderColor: Color?,
    onClick: () -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val hovered by interaction.collectIsHoveredAsState()
    val pressed by interaction.collectIsPressedAsState()
    val fill by animateColorAsState(
        targetValue = when {
            pressed -> pressFill
            hovered -> hoverFill
            else -> restFill
        },
        animationSpec = tween(120),
        label = "updateBtnFill",
    )
    val contentColor by animateColorAsState(
        targetValue = if (hovered || pressed) hoverTextColor else textColor,
        animationSpec = tween(120),
        label = "updateBtnText",
    )
    val scale by animateFloatAsState(
        targetValue = if (pressed) 0.98f else 1f,
        animationSpec = tween(90),
        label = "updateBtnScale",
    )
    val shape = RoundedCornerShape(DesktopRadiusSm)
    Box(
        modifier = Modifier
            .heightIn(min = 36.dp)
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
            }
            .clip(shape)
            .background(fill)
            .then(if (borderColor != null) Modifier.border(0.5.dp, borderColor, shape) else Modifier)
            .hoverable(interaction)
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(interactionSource = interaction, indication = null, onClick = onClick)
            .padding(horizontal = 15.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = contentColor,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = fontWeight,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun UpdateReleaseNotes(
    notes: String,
    maxHeight: Dp = 220.dp,
    maxLines: Int? = null,
) {
    val parsed = remember(notes) { parseReleaseNoteLines(notes) }
    if (parsed.isEmpty()) return
    val visibleLines = if (maxLines != null) parsed.take(maxLines) else parsed
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = maxHeight)
            .desktopCardInset(RoundedCornerShape(DesktopRadiusMd))
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        visibleLines.forEach { item ->
            when (item) {
                is ReleaseNoteLine.Lead -> Text(
                    text = formatInlineMarkdown(item.text),
                    style = MaterialTheme.typography.bodySmall,
                    color = DesktopTextSecondary,
                )
                is ReleaseNoteLine.Heading -> Text(
                    text = formatInlineMarkdown(item.text),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    modifier = Modifier.padding(top = 4.dp),
                )
                is ReleaseNoteLine.Bullet -> Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Top,
                ) {
                    Text(
                        text = "•",
                        style = MaterialTheme.typography.bodySmall,
                        color = DesktopTextSecondary,
                        modifier = Modifier.padding(end = 8.dp),
                    )
                    Text(
                        text = formatInlineMarkdown(item.text),
                        style = MaterialTheme.typography.bodySmall,
                        color = Color.White.copy(alpha = 0.86f),
                        modifier = Modifier.weight(1f),
                    )
                }
                is ReleaseNoteLine.Paragraph -> Text(
                    text = formatInlineMarkdown(item.text),
                    style = MaterialTheme.typography.bodySmall,
                    color = Color.White.copy(alpha = 0.82f),
                )
            }
        }
    }
}

internal fun parseReleaseNoteLines(raw: String, maxChars: Int = 1600): List<ReleaseNoteLine> {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return emptyList()
    val source = if (trimmed.length <= maxChars) {
        trimmed
    } else {
        val cut = trimmed.take(maxChars)
        val lineEnd = cut.lastIndexOf('\n')
        (if (lineEnd > maxChars / 2) cut.substring(0, lineEnd) else cut).trimEnd() + "\n…"
    }

    val result = mutableListOf<ReleaseNoteLine>()
    var sawFirstNonBlank = false
    for (rawLine in source.lineSequence()) {
        val line = rawLine.trim()
        if (line.isEmpty()) continue
        if (!sawFirstNonBlank) {
            sawFirstNonBlank = true
            if (VERSION_HEADER_PATTERN.matches(line)) continue
        }
        if (HORIZONTAL_RULE_PATTERN.matches(line)) continue
        val headingMatch = HEADING_PATTERN.matchEntire(line)
        when {
            headingMatch != null -> {
                val heading = headingMatch.groupValues[2].trim()
                if (heading.isNotEmpty()) result += ReleaseNoteLine.Heading(heading)
            }
            line.startsWith(">") -> {
                val lead = line.removePrefix(">").trim()
                if (lead.isNotEmpty()) result += ReleaseNoteLine.Lead(lead)
            }
            line.startsWith("- ") || line.startsWith("* ") || line.startsWith("• ") -> {
                val bullet = line.drop(2).trim()
                if (bullet.isNotEmpty()) result += ReleaseNoteLine.Bullet(bullet)
            }
            else -> result += ReleaseNoteLine.Paragraph(line)
        }
    }
    return result
}

internal fun formatInlineMarkdown(text: String): AnnotatedString = buildAnnotatedString {
    var i = 0
    while (i < text.length) {
        if (text.startsWith("**", i)) {
            val close = text.indexOf("**", i + 2)
            if (close > i + 2) {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = Color.White)) {
                    append(text.substring(i + 2, close))
                }
                i = close + 2
                continue
            }
        }
        if (text[i] == '`') {
            val close = text.indexOf('`', i + 1)
            if (close > i + 1) {
                withStyle(SpanStyle(color = Color.White.copy(alpha = 0.95f), fontWeight = FontWeight.Medium)) {
                    append(text.substring(i + 1, close))
                }
                i = close + 1
                continue
            }
        }
        append(text[i])
        i++
    }
}

private fun versionTitle(info: DesktopUpdateChecker.UpdateInfo): String =
    DesktopStrings.format("d_update_version_title", info.version, fallback = "Griffin %1\$s")

private fun versionRangeLabel(nextVersion: String): String =
    "v${DesktopUpdateChecker.currentVersion} → v$nextVersion"

private fun downloadSizeText(state: DesktopSelfUpdater.State.Downloading): String {
    fun megabytes(bytes: Long) = "%.1f MB".format(bytes / (1024.0 * 1024.0))
    val total = state.totalBytes ?: return megabytes(state.downloadedBytes)
    return "${megabytes(state.downloadedBytes)} / ${megabytes(total)}"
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
