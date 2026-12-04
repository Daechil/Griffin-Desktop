package com.music.bitchord.desktop

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.dp
import com.music.bitchord.data.sources.lossless.LosslessProvider
import com.music.bitchord.data.sources.lossless.ZarzException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * KO: the one Tidal/Qobuz check in progress, whoever asked for it — the Sources switch, or
 * [DesktopLosslessHost] verifying again by itself — so two never run at once.
 */
internal object DesktopLosslessVerifier {

    data class Pending(val kind: DesktopSourceKind, val error: String? = null)

    private val _pending = MutableStateFlow<Pending?>(null)
    val pending: StateFlow<Pending?> get() = _pending

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var job: Job? = null

    /** Opens [kind]'s check in the browser, unless it is verified or already being checked. */
    fun request(kind: DesktopSourceKind) {
        if (DesktopLossless.verified(kind)) return
        if (_pending.value?.kind == kind && job?.isActive == true) return
        job?.cancel()
        _pending.value = Pending(kind)
        job = scope.launch {
            runCatching { DesktopLossless.verify(kind) }
                .onSuccess {
                    if (_pending.value?.kind == kind) _pending.value = null
                    DesktopPlayerHost.showMessage(
                        DesktopStrings.format("lossless_verified_toast", kind.label, fallback = "%1\$s verified"),
                    )
                }
                .onFailure {
                    if (it is CancellationException && it !is TimeoutCancellationException) return@onFailure
                    _pending.value = Pending(kind, failureMessage(it))
                }
        }
    }

    /** Stops waiting for the check; whether that leaves the source on is the caller's call. */
    fun dismiss() {
        job?.cancel()
        job = null
        _pending.value = null
    }

    private fun failureMessage(error: Throwable): String = when (error) {
        is ZarzException -> DesktopStrings["lossless_verify_failed", "Verification failed"]
        is java.io.IOException -> DesktopStrings["lossless_verify_unreachable", "Verification service unreachable"]
        else -> DesktopStrings["lossless_verify_failed", "Verification failed"]
    }
}

/**
 * KO: what the Sources row says under Tidal or Qobuz: verified until when, expired, or what turning
 * it on will do.
 */
@Composable
internal fun losslessSourceStatus(config: DesktopSourceConfig): String {
    val session = DesktopLossless.provider(config.kind).session
    val verified by session.verified.collectAsState()
    val expired by session.expired.collectAsState()
    val until by session.expiresAtMs.collectAsState()
    val auto by DesktopLossless.autoVerify.collectAsState()
    return when {
        verified -> until?.let {
            DesktopStrings.format("lossless_verified_until", formatSessionEnd(it), fallback = "Verified · until %1\$s")
        } ?: DesktopStrings["lossless_verified", "Verified"]
        config.enabled && auto -> DesktopStrings["lossless_auto_verify_waiting", "Needs verifying · asked next time the app opens"]
        expired -> DesktopStrings["lossless_verify_expired", "Verification expired · turn on again"]
        else -> DesktopStrings["lossless_verify_on_enable", "Verifies when turned on"]
    }
}

/** The locale's short time, with the date when it isn't today. */
internal fun formatSessionEnd(ms: Long): String {
    val at = Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault())
    val style = if (at.toLocalDate() == LocalDate.now()) {
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)
    } else {
        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT)
    }
    return at.format(style)
}

/**
 * KO: the phone's lossless upkeep, on the desktop, while the window is open:
 * - the check dialog for whichever source is being verified;
 * - "Verify again automatically": an enabled source that isn't verified opens its check when the
 *   window comes to the front (each time it does — dismissing it waits for the next);
 * - sessions are renewed in their last hour (no captcha), every [CHECK_EVERY_MS];
 * - with auto verify off, a session that ends turns its source off and says so, as on the phone.
 */
@Composable
internal fun DesktopLosslessHost(
    sourceConfigs: List<DesktopSourceConfig>,
    onSwitchOff: (DesktopSourceConfig) -> Unit,
) {
    val focused = LocalWindowInfo.current.isWindowFocused
    val auto by DesktopLossless.autoVerify.collectAsState()
    val tidalVerified by LosslessProvider.Tidal.session.verified.collectAsState()
    val qobuzVerified by LosslessProvider.Qobuz.session.verified.collectAsState()
    val pending by DesktopLosslessVerifier.pending.collectAsState()
    val waiting = sourceConfigs.filter {
        it.enabled && DesktopLossless.isLossless(it.kind) && !DesktopLossless.verified(it.kind)
    }.map { it.kind }

    // Only on the way to the front (and at start): a dismissed check is not asked again until the
    // window has been away and come back.
    LaunchedEffect(auto, focused) {
        if (auto && focused && DesktopLosslessVerifier.pending.value == null) {
            waiting.firstOrNull()?.let(DesktopLosslessVerifier::request)
        }
    }
    // A second source still waiting once the first is done.
    LaunchedEffect(auto, tidalVerified, qobuzVerified) {
        if (auto && focused && DesktopLosslessVerifier.pending.value == null) {
            waiting.firstOrNull()?.let(DesktopLosslessVerifier::request)
        }
    }

    val latestConfigs = rememberUpdatedConfigs(sourceConfigs)
    LaunchedEffect(Unit) {
        LosslessProvider.all.forEach { provider ->
            launch {
                provider.session.lost.collect {
                    val kind = DesktopLossless.kindOf(provider)
                    val config = latestConfigs.value.firstOrNull { it.kind == kind && it.enabled } ?: return@collect
                    if (DesktopLossless.autoVerify.value) return@collect
                    onSwitchOff(config)
                    DesktopPlayerHost.showMessage(
                        DesktopStrings.format(
                            "lossless_verify_expired_notice", provider.label,
                            fallback = "%1\$s verification expired. Turn it on again in Sources to keep lossless.",
                        ),
                    )
                }
            }
        }
        while (true) {
            LosslessProvider.all.forEach { runCatching { it.session.renewOrCheck() } }
            delay(CHECK_EVERY_MS)
        }
    }

    pending?.let { (kind, error) ->
        AlertDialog(
            onDismissRequest = {},
            title = { Text(DesktopStrings.format("lossless_verify_title", kind.label, fallback = "Verify %1\$s")) },
            text = {
                Column {
                    Text(
                        DesktopStrings[
                            "d_lossless_browser_hint",
                            "Complete the Cloudflare check in your browser. Griffin finishes by itself.",
                        ],
                    )
                    Spacer(Modifier.height(12.dp))
                    if (error == null) {
                        CircularProgressIndicator(color = DesktopAccent)
                    } else {
                        Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
            },
            confirmButton = {
                if (error != null) {
                    TextButton(onClick = { DesktopLosslessVerifier.request(kind) }) {
                        Text(DesktopStrings["try_again", "Try again"])
                    }
                }
            },
            dismissButton = {
                TextButton(onClick = {
                    DesktopLosslessVerifier.dismiss()
                    // As on the phone: without auto verify, a source that was not verified goes off.
                    if (!DesktopLossless.autoVerify.value && !DesktopLossless.verified(kind)) {
                        latestConfigs.value.firstOrNull { it.kind == kind && it.enabled }?.let(onSwitchOff)
                    }
                }) { Text(DesktopStrings["cancel", "Cancel"]) }
            },
        )
    }
}

@Composable
private fun rememberUpdatedConfigs(configs: List<DesktopSourceConfig>): MutableStateFlow<List<DesktopSourceConfig>> {
    val holder = remember { MutableStateFlow(configs) }
    holder.value = configs
    return holder
}

private const val CHECK_EVERY_MS = 5 * 60_000L
