package com.music.bitchord.desktop

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.ManageAccounts
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.music.bitchord.ui.icons.BitChordIcons
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * The account button in the toolbar: the listener's photo, or a person glyph when there is nobody
 * signed in.
 */
@Composable
internal fun DesktopAccountButton(
    avatar: String?,
    onClick: () -> Unit,
) {
    DesktopTooltip(DesktopStrings["accounts", "Accounts"]) {
    Box(
        // Rests at the toolbar buttons' hover wash and brightens a step when pointed at.
        Modifier.size(36.dp).clip(CircleShape)
            .desktopHoverWash(restAlpha = 0.12f, hoverAlpha = 0.2f)
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        if (avatar != null) {
            DesktopArtwork(
                avatar,
                Modifier
                    .size(26.dp)
                    .clip(CircleShape)
                    .border(1.dp, Color.White.copy(alpha = 0.18f), CircleShape),
                contentScale = ContentScale.Crop,
                px = 96,
            )
        } else {
            Box(
                Modifier
                    .size(26.dp)
                    .clip(CircleShape)
                    .background(Color.White.copy(alpha = 0.14f))
                    .border(1.dp, Color.White.copy(alpha = 0.18f), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.Rounded.Person,
                    DesktopStrings["accounts", "Accounts"],
                    tint = Color.White.copy(alpha = 0.85f),
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
    }
}

/**
 * The account switcher: every login this app holds, the channels under each, and the actions that
 * change the set.
 */
@Composable
internal fun DesktopAccountSelector(
    accounts: List<DesktopGoogleAccount>,
    activeAccountId: String?,
    activeProfileId: String?,
    busy: Boolean,
    onSelect: (DesktopGoogleAccount, DesktopYouTubeProfile) -> Unit,
    onAddAccount: () -> Unit,
    onRemoveAccount: (DesktopGoogleAccount) -> Unit,
    onOpenSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    var managing by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxSize()) {
        // The scrim is its own layer rather than a modifier on the container.
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.5f))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
        )
        val shape = RoundedCornerShape(20.dp)
        Column(
            Modifier
                .align(Alignment.TopEnd)
                .padding(top = 64.dp, end = 24.dp)
                .widthIn(max = 380.dp)
                .fillMaxWidth()
                .clip(shape)
                // The same frosted pane the floating bars are made of, sampling the page underneath
                // rather than sitting on a flat fill.
                .desktopBarGlass(shape),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 18.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    if (accounts.isEmpty()) DesktopStrings["accounts", "Accounts"] else DesktopStrings["switch_account", "Switch account"],
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                )
                Spacer(Modifier.weight(1f))
                if (busy) CircularProgressIndicator(color = DesktopAccent, modifier = Modifier.size(16.dp))
            }
            LazyColumn(Modifier.heightIn(max = 460.dp)) {
                if (accounts.isEmpty()) {
                    item {
                        Text(
                            DesktopStrings[
                                "d_nobody_is_signed_in",
                                "Nobody is signed in. Your library, playlists and history need a " +
                                    "YouTube Music account.",
                            ],
                            style = MaterialTheme.typography.bodySmall,
                            color = DesktopSecondary,
                            modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
                        )
                    }
                }
                accounts.forEach { account ->
                    item(key = "header-${account.accountId}") {
                        Text(
                            account.email.ifBlank { account.name.ifBlank { DesktopStrings["d_account", "Account"] } },
                            style = MaterialTheme.typography.labelMedium,
                            color = DesktopSecondary,
                            modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 4.dp),
                        )
                    }
                    items(account.profiles.size, key = { "p-${account.accountId}-$it" }) { index ->
                        val profile = account.profiles[index]
                        DesktopProfileRow(
                            profile = profile,
                            selected = account.accountId == activeAccountId &&
                                profile.profileId == activeProfileId,
                            managing = managing,
                            onClick = { onSelect(account, profile); onDismiss() },
                            onRemove = { onRemoveAccount(account) },
                        )
                    }
                }
                item { DesktopSelectorAction(BitChordIcons.Plus, DesktopStrings["add_account", "Add account"], onAddAccount) }
                if (accounts.isNotEmpty()) {
                    item {
                        DesktopSelectorAction(Icons.Rounded.ManageAccounts, DesktopStrings["manage_accounts", "Manage accounts"]) {
                            managing = !managing
                        }
                    }
                }
                item { DesktopSelectorAction(Icons.Rounded.Settings, DesktopStrings["settings", "Settings"], onOpenSettings) }
                item { Spacer(Modifier.height(10.dp)) }
            }
        }
    }
}

@Composable
private fun DesktopProfileRow(
    profile: DesktopYouTubeProfile,
    selected: Boolean,
    managing: Boolean,
    onClick: () -> Unit,
    onRemove: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .desktopHoverFill()
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(onClick = if (managing) onRemove else onClick)
            .padding(horizontal = 20.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (profile.avatar != null) {
            DesktopArtwork(
                profile.avatar,
                Modifier.size(38.dp).clip(CircleShape),
                contentScale = ContentScale.Crop,
                px = 128,
            )
        } else {
            Icon(
                Icons.Rounded.Person,
                null,
                tint = DesktopSecondary,
                modifier = Modifier.size(38.dp),
            )
        }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(profile.name, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                profile.handle.ifBlank { if (profile.isBrandAccount) DesktopStrings["brand_account", "Brand account"] else DesktopStrings["personal", "Personal"] },
                style = MaterialTheme.typography.bodySmall,
                color = DesktopSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        when {
            managing -> Text(DesktopStrings["sign_out", "Sign out"], color = DesktopDestructive, style = MaterialTheme.typography.labelMedium)
            selected -> Icon(BitChordIcons.Check, DesktopStrings["selected", "Selected"], tint = DesktopAccent, modifier = Modifier.size(20.dp))
        }
    }
}

@Composable
private fun DesktopSelectorAction(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    onClick: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .desktopHoverFill()
            .pointerHoverIcon(PointerIcon.Hand)
            .clickable(onClick = onClick)
            .padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = Color.White.copy(alpha = 0.85f), modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(16.dp))
        Text(label, color = Color.White)
    }
}

/** What [DesktopSignInDialog]'s `busy` holds while the in-app sign-in window is open. */
internal const val WEB_SIGN_IN = "Google"

/** What [DesktopSignInDialog]'s `busy` holds while the system browser sign-in window is open. */
internal const val SYSTEM_BROWSER_SIGN_IN = "SystemBrowser"

/** Signing in: the user's installed Chrome/Edge, their already-logged-in browser, or a Firefox profile. */
@Composable
internal fun DesktopSignInDialog(
    /** The installed Chromium browser (e.g. Chrome, Edge) available for automatic sign-in, if any. */
    systemBrowserName: String?,
    onSystemBrowserSignIn: () -> Unit,
    /** Whether the fallback JavaFX in-app sign-in window can be shown; see [DesktopWebSignIn]. */
    webSignIn: Boolean,
    onWebSignIn: () -> Unit,
    onImport: (DesktopBrowserCookies.Profile) -> Unit,
    onPaste: (String) -> Unit,
    busy: String?,
    error: String?,
    onDismiss: () -> Unit,
) {
    var profiles by remember { mutableStateOf<List<DesktopBrowserCookies.Profile>?>(null) }
    var pasting by remember { mutableStateOf(false) }
    var pasted by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        profiles = withContext(Dispatchers.IO) {
            DesktopBrowserCookies.profiles().filterNot {
                DesktopPlatform.isWindows && it.family == DesktopBrowserCookies.Family.CHROMIUM
            }
        }
    }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.5f))
                // Swallows clicks without dismissing: leaving now would cancel a sign-in that is
                // still open, so only the close button does that.
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                ),
        )
        val shape = RoundedCornerShape(20.dp)
        Column(
            Modifier
                .widthIn(max = 540.dp)
                .fillMaxWidth()
                .clip(shape)
                .desktopBarGlass(shape)
                .padding(bottom = 12.dp),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(start = 22.dp, end = 10.dp, top = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    DesktopStrings["sign_in_youtube_music", "Sign in to YouTube Music"],
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    modifier = Modifier.weight(1f).padding(top = 10.dp),
                )
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Rounded.Close, DesktopStrings["close", "Close"], tint = DesktopSecondary)
                }
            }
            Text(
                when {
                    systemBrowserName != null -> DesktopStrings.format(
                        "d_sign_in_dialog_intro_browser",
                        systemBrowserName,
                        fallback = "Sign in using your installed %1\$s window, or import directly from your already signed-in browser.",
                    )
                    webSignIn -> DesktopStrings[
                        "d_sign_in_with_google_in_a_window",
                        "Sign in with Google in a BitChord window, then choose \"Use this profile\".",
                    ]
                    else -> DesktopStrings[
                        "d_google_signs_in_inside_a_browser",
                        "Google signs in inside a browser and hands back a session. Pick a browser " +
                            "here that is already signed in and BitChord will use its session.",
                    ]
                },
                style = MaterialTheme.typography.bodySmall,
                color = DesktopSecondary,
                modifier = Modifier.padding(start = 22.dp, end = 22.dp, top = 6.dp, bottom = 10.dp),
            )
            (localError ?: error)?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = DesktopAccent,
                    modifier = Modifier.padding(horizontal = 22.dp).padding(bottom = 8.dp),
                )
            }
            when {
                pasting -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 22.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                localError = null
                                DesktopExternalLinks.open("https://music.youtube.com/").onFailure {
                                    localError = it.message
                                }
                            },
                            modifier = Modifier.fillMaxWidth().pointerHoverIcon(PointerIcon.Hand),
                            shape = RoundedCornerShape(10.dp),
                            border = androidx.compose.foundation.BorderStroke(1.dp, Color.White.copy(alpha = 0.20f)),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = Color.White),
                        ) {
                            Icon(
                                Icons.AutoMirrored.Rounded.OpenInNew,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                DesktopStrings[
                                    "d_open_ytm_in_browser",
                                    "1. Open YouTube Music in my browser",
                                ],
                            )
                        }
                        Text(
                            DesktopStrings[
                                "d_browser_import_guide",
                                "In your browser, press F12 → Network → right-click any request → Copy as cURL (or fetch / PowerShell / Cookie), then click the button below.",
                            ],
                            style = MaterialTheme.typography.bodySmall,
                            color = DesktopSecondary,
                        )
                        Button(
                            onClick = {
                                localError = null
                                val clip = DesktopExternalLinks.paste()?.trim().orEmpty()
                                if (clip.isBlank()) {
                                    localError = DesktopStrings[
                                        "d_clipboard_empty",
                                        "Your clipboard is empty. Copy cURL or Cookie from your browser first.",
                                    ]
                                } else {
                                    pasted = clip
                                    onPaste(clip)
                                }
                            },
                            enabled = busy == null,
                            modifier = Modifier.fillMaxWidth().pointerHoverIcon(PointerIcon.Hand),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = DesktopAccent,
                                contentColor = Color.White,
                            ),
                        ) {
                            Icon(
                                Icons.Rounded.ContentPaste,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                DesktopStrings[
                                    "d_sign_in_from_clipboard",
                                    "2. Sign in from clipboard",
                                ],
                            )
                        }
                        BasicTextField(
                            value = pasted,
                            onValueChange = {
                                localError = null
                                pasted = it
                            },
                            singleLine = false,
                            textStyle = MaterialTheme.typography.bodySmall.copy(color = Color.White),
                            cursorBrush = SolidColor(DesktopAccent),
                            decorationBox = { inner ->
                                Box(Modifier.fillMaxWidth()) {
                                    if (pasted.isBlank()) {
                                        Text(
                                            DesktopStrings[
                                                "d_paste_any_format_hint",
                                                "Or paste here directly (supports cURL, fetch, PowerShell, or Cookie)",
                                            ],
                                            style = MaterialTheme.typography.bodySmall,
                                            color = DesktopSecondary.copy(alpha = 0.7f),
                                        )
                                    }
                                    inner()
                                }
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 72.dp, max = 140.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(Color.White.copy(alpha = 0.08f))
                                .padding(12.dp),
                        )
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                        ) {
                            TextButton(
                                onClick = {
                                    localError = null
                                    pasting = false
                                },
                                modifier = Modifier.pointerHoverIcon(PointerIcon.Hand),
                            ) {
                                Text(DesktopStrings["back", "Back"], color = DesktopSecondary)
                            }
                            TextButton(
                                onClick = {
                                    localError = null
                                    onPaste(pasted.trim())
                                },
                                enabled = pasted.isNotBlank() && busy == null,
                                modifier = Modifier.pointerHoverIcon(PointerIcon.Hand),
                            ) {
                                Text(DesktopStrings["sign_in", "Sign in"], color = DesktopAccent)
                            }
                        }
                    }
                }
                profiles == null -> Row(
                    Modifier.fillMaxWidth().padding(22.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(color = DesktopAccent, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(12.dp))
                    Text(DesktopStrings["d_looking_for_browsers", "Looking for browsers…"], color = DesktopSecondary)
                }
                else -> LazyColumn(Modifier.heightIn(max = 360.dp)) {
                    val found = profiles.orEmpty()
                    if (systemBrowserName != null) {
                        item(key = "system-browser-sign-in") {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 66.dp)
                                    .desktopHoverFill()
                                    .pointerHoverIcon(PointerIcon.Hand)
                                    .clickable(enabled = busy == null) {
                                        localError = null
                                        onSystemBrowserSignIn()
                                    }
                                    .padding(horizontal = 22.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    Icons.Rounded.Language,
                                    null,
                                    tint = DesktopAccent,
                                    modifier = Modifier.size(20.dp),
                                )
                                Spacer(Modifier.width(14.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        DesktopStrings.format(
                                            "d_sign_in_with_browser",
                                            systemBrowserName,
                                            fallback = "Sign in with %1\$s",
                                        ),
                                        color = Color.White,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    Text(
                                        if (busy == SYSTEM_BROWSER_SIGN_IN) {
                                            DesktopStrings.format(
                                                "d_sign_in_with_browser_waiting",
                                                systemBrowserName,
                                                fallback = "Finish signing in inside the %1\$s window…",
                                            )
                                        } else {
                                            DesktopStrings.format(
                                                "d_sign_in_with_browser_subtitle",
                                                systemBrowserName,
                                                fallback = "Uses your installed %1\$s instead of the built-in window, and closes automatically.",
                                            )
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = DesktopSecondary,
                                    )
                                }
                                if (busy == SYSTEM_BROWSER_SIGN_IN) {
                                    Spacer(Modifier.width(8.dp))
                                    CircularProgressIndicator(color = DesktopAccent, modifier = Modifier.size(16.dp))
                                }
                            }
                        }
                    } else if (webSignIn) {
                        item(key = "web-sign-in") {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 62.dp)
                                    .desktopHoverFill()
                                    .pointerHoverIcon(PointerIcon.Hand)
                                    .clickable(enabled = busy == null) {
                                        localError = null
                                        onWebSignIn()
                                    }
                                    .padding(horizontal = 22.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(DesktopStrings["d_sign_in_with_google", "Sign in with Google"], color = Color.White)
                                    Text(
                                        if (busy == WEB_SIGN_IN) {
                                            DesktopStrings["d_finish_in_the_sign_in_window", "Finish in the sign-in window, then choose \"Use this profile\""]
                                        } else {
                                            DesktopStrings["d_opens_googles_sign_in_page", "Opens Google's sign-in page in a BitChord window"]
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = DesktopSecondary,
                                    )
                                }
                                if (busy == WEB_SIGN_IN) {
                                    CircularProgressIndicator(color = DesktopAccent, modifier = Modifier.size(14.dp))
                                }
                            }
                        }
                    }
                    item(key = "my-browser-import") {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 64.dp)
                                .desktopHoverFill()
                                .pointerHoverIcon(PointerIcon.Hand)
                                .clickable(enabled = busy == null) {
                                    localError = null
                                    pasting = true
                                }
                                .padding(horizontal = 22.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                Icons.AutoMirrored.Rounded.OpenInNew,
                                null,
                                tint = Color.White.copy(alpha = 0.85f),
                                modifier = Modifier.size(20.dp),
                            )
                            Spacer(Modifier.width(14.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    DesktopStrings["d_import_from_my_browser", "Import from my signed-in browser"],
                                    color = Color.White,
                                )
                                Text(
                                    DesktopStrings[
                                        "d_import_from_my_browser_subtitle",
                                        "Open YouTube Music in your everyday browser and sign in from a copied cURL or Cookie.",
                                    ],
                                    style = MaterialTheme.typography.bodySmall,
                                    color = DesktopSecondary,
                                )
                            }
                        }
                    }
                    items(found.size, key = { found[it].database.toString() }) { index ->
                        val profile = found[index]
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 52.dp)
                                .desktopHoverFill()
                                .pointerHoverIcon(PointerIcon.Hand)
                                .clickable(enabled = busy == null) {
                                    localError = null
                                    onImport(profile)
                                }
                                .padding(horizontal = 22.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(profile.label, color = Color.White, modifier = Modifier.weight(1f))
                            if (busy == profile.label) {
                                CircularProgressIndicator(color = DesktopAccent, modifier = Modifier.size(14.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}
