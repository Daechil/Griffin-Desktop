package com.music.bitchord.desktop

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.dp
import com.music.bitchord.data.runCatchingCancellable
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
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * KO: manages the Tidal/Qobuz verification queue with stage updates, relay-link recovery, and
 * per-session auto-verify suppression after a user cancellation.
 */
internal object DesktopLosslessVerifier {

    data class Pending(
        val kind: DesktopSourceKind,
        val stage: DesktopLosslessStage = DesktopLosslessStage.PREPARING,
        val relayUrl: String? = null,
        val error: String? = null,
        val queueIndex: Int = 1,
        val queueTotal: Int = 1,
        /** Which run of [startVerification] this is, so a superseded run's callbacks touch nothing. */
        val attemptId: Long = 0,
    )

    private val lock = Any()
    private val queue = ArrayDeque<DesktopSourceKind>()
    private val suppressedInSession = mutableSetOf<DesktopSourceKind>()
    private var batchCompleted = 0
    private var currentKind: DesktopSourceKind? = null

    private val _pending = MutableStateFlow<Pending?>(null)
    val pending: StateFlow<Pending?> get() = _pending

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile
    private var job: Job? = null
    private val attempts = java.util.concurrent.atomic.AtomicLong()

    fun isSuppressed(kind: DesktopSourceKind): Boolean = synchronized(lock) { kind in suppressedInSession }

    fun clearSuppression(kind: DesktopSourceKind) {
        synchronized(lock) { suppressedInSession.remove(kind) }
    }

    /** Enqueues [kind]'s verification unless it is verified, active, or suppressed for auto-verify. */
    fun request(kind: DesktopSourceKind, userInitiated: Boolean = true) {
        if (!DesktopLossless.isLossless(kind) || DesktopLossless.verified(kind)) return
        val toStart: Triple<DesktopSourceKind, Int, Int>? = synchronized(lock) {
            if (userInitiated) {
                suppressedInSession.remove(kind)
            } else if (kind in suppressedInSession) {
                return@synchronized null
            }

            val active = job?.isActive == true
            val existing = _pending.value
            if (active && currentKind == kind && existing?.error == null) {
                return@synchronized null
            }
            if (active && currentKind != kind) {
                if (kind !in queue) {
                    queue.addLast(kind)
                    if (existing != null) {
                        _pending.value = existing.copy(queueTotal = batchCompleted + 1 + queue.size)
                    }
                }
                return@synchronized null
            }
            if (existing?.kind == kind && existing.error != null) {
                job?.cancel()
            }
            currentKind = kind
            val index = batchCompleted + 1
            val total = batchCompleted + 1 + queue.size
            Triple(kind, index, total)
        }
        if (toStart == null) return

        startVerification(toStart.first, toStart.second, toStart.third)
    }

    /** Queues all unverified lossless sources in [kinds] sequentially. */
    fun requestAll(kinds: List<DesktopSourceKind>) {
        kinds.filter { DesktopLossless.isLossless(it) && !DesktopLossless.verified(it) }
            .forEach { request(it, userInitiated = true) }
    }

    fun retryCurrent() {
        val kind = _pending.value?.kind ?: return
        request(kind, userInitiated = true)
    }

    fun reopenBrowser(): Boolean {
        val url = _pending.value?.relayUrl ?: return false
        return DesktopExternalLinks.open(url).isSuccess
    }

    fun copyRelayUrl(): Boolean {
        val url = _pending.value?.relayUrl ?: return false
        return DesktopExternalLinks.copy(url).isSuccess
    }

    /**
     * Cancels any active or queued verification, clears state, and optionally suppresses auto-verify
     * for those sources until the listener manually initiates verification again.
     *
     * @return all affected [DesktopSourceKind] entries so callers can roll back switches if desired.
     */
    fun dismiss(suppressAutoVerify: Boolean = true): List<DesktopSourceKind> {
        val affected: List<DesktopSourceKind>
        synchronized(lock) {
            affected = buildList {
                (currentKind ?: _pending.value?.kind)?.let(::add)
                addAll(queue)
            }.distinct()
            if (suppressAutoVerify) suppressedInSession.addAll(affected)
            job?.cancel()
            job = null
            queue.clear()
            currentKind = null
            batchCompleted = 0
            _pending.value = null
        }
        return affected
    }

    /** Cancels verification only for [kind], advancing to the next queued source if any. */
    fun cancelKind(kind: DesktopSourceKind) {
        val nextToStart: Triple<DesktopSourceKind, Int, Int>? = synchronized(lock) {
            queue.remove(kind)
            if (currentKind == kind) {
                job?.cancel()
                job = null
                currentKind = null
                val next = queue.removeFirstOrNull()
                if (next != null) {
                    currentKind = next
                    val index = batchCompleted + 1
                    val total = batchCompleted + 1 + queue.size
                    Triple(next, index, total)
                } else {
                    batchCompleted = 0
                    _pending.value = null
                    null
                }
            } else {
                _pending.value?.let { existing ->
                    _pending.value = existing.copy(queueTotal = batchCompleted + 1 + queue.size)
                }
                null
            }
        }
        if (nextToStart != null) {
            startVerification(nextToStart.first, nextToStart.second, nextToStart.third)
        }
    }

    internal fun resetForTest() {
        dismiss(suppressAutoVerify = false)
        synchronized(lock) { suppressedInSession.clear() }
    }

    private fun startVerification(kind: DesktopSourceKind, queueIndex: Int, queueTotal: Int) {
        var hadBrowser = false
        val attempt = attempts.incrementAndGet()
        _pending.value = Pending(
            kind = kind,
            stage = DesktopLosslessStage.PREPARING,
            queueIndex = queueIndex,
            queueTotal = queueTotal,
            attemptId = attempt,
        )
        fun ownUpdate(change: (Pending) -> Pending) =
            _pending.update { p -> if (p?.attemptId == attempt) change(p) else p }
        job = scope.launch {
            runCatching {
                DesktopLossless.verify(
                    kind = kind,
                    onRelayReady = { url ->
                        hadBrowser = true
                        ownUpdate { it.copy(relayUrl = url) }
                    },
                    onStage = { stage -> ownUpdate { it.copy(stage = stage) } },
                )
            }.onSuccess {
                // Superseded (dismissed, cancelled or retried) while finishing: the newer run owns the UI.
                if (_pending.value?.attemptId != attempt) return@onSuccess
                if (hadBrowser) {
                    DesktopWindowVisibility.show()
                }
                DesktopPlayerHost.showMessage(
                    DesktopStrings.format("lossless_verified_toast", kind.label, fallback = "%1\$s verified"),
                )
                advanceQueueAfterSuccess(kind)
            }.onFailure { error ->
                if (error is CancellationException && error !is TimeoutCancellationException) return@onFailure
                ownUpdate { it.copy(error = failureMessage(error)) }
            }
        }
    }

    private fun advanceQueueAfterSuccess(completedKind: DesktopSourceKind) {
        val nextToStart: Triple<DesktopSourceKind, Int, Int>? = synchronized(lock) {
            if (currentKind != completedKind) return@synchronized null
            val next = queue.removeFirstOrNull()
            if (next != null) {
                batchCompleted++
                currentKind = next
                val index = batchCompleted + 1
                val total = batchCompleted + 1 + queue.size
                Triple(next, index, total)
            } else {
                currentKind = null
                batchCompleted = 0
                _pending.value = null
                null
            }
        }
        if (nextToStart != null) {
            startVerification(nextToStart.first, nextToStart.second, nextToStart.third)
        }
    }

    private fun failureMessage(error: Throwable): String = when (error) {
        is TimeoutCancellationException -> DesktopStrings[
            "d_lossless_verify_timeout",
            "Verification timed out. Please try again.",
        ]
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
 *   window comes to the front unless suppressed in this session;
 * - sessions are renewed in their last hour (no captcha), every [CHECK_EVERY_MS];
 * - with auto verify off, a session that ends turns its source off and says so, as on the phone.
 */
@OptIn(ExperimentalLayoutApi::class)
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

    // Only on the way to the front (and at start): a dismissed check is not asked again during this session.
    LaunchedEffect(auto, focused) {
        if (auto && focused && DesktopLosslessVerifier.pending.value == null) {
            waiting.firstOrNull { !DesktopLosslessVerifier.isSuppressed(it) }
                ?.let { DesktopLosslessVerifier.request(it, userInitiated = false) }
        }
    }
    // A second source still waiting once the first is done.
    LaunchedEffect(auto, tidalVerified, qobuzVerified) {
        if (auto && focused && DesktopLosslessVerifier.pending.value == null) {
            waiting.firstOrNull { !DesktopLosslessVerifier.isSuppressed(it) }
                ?.let { DesktopLosslessVerifier.request(it, userInitiated = false) }
        }
    }

    val latestConfigs = rememberUpdatedConfigs(sourceConfigs)
    val currentOnSwitchOff by rememberUpdatedState(onSwitchOff)
    LaunchedEffect(Unit) {
        LosslessProvider.all.forEach { provider ->
            launch {
                provider.session.lost.collect {
                    val kind = DesktopLossless.kindOf(provider)
                    val config = latestConfigs.value.firstOrNull { it.kind == kind && it.enabled } ?: return@collect
                    if (DesktopLossless.autoVerify.value) return@collect
                    currentOnSwitchOff(config)
                    DesktopPlayerHost.showMessage(
                        DesktopStrings.format(
                            "lossless_verify_expired_notice",
                            provider.label,
                            fallback = "%1\$s verification expired. Turn it on again in Sources to keep lossless.",
                        ),
                    )
                }
            }
        }
        while (true) {
            LosslessProvider.all.forEach { runCatchingCancellable { it.session.renewOrCheck() } }
            delay(CHECK_EVERY_MS)
        }
    }

    pending?.let { state ->
        // Delay showing PREPARING slightly so silent broker grants finish without flashing a dialog.
        var showPreparing by remember(state.kind) { mutableStateOf(state.stage != DesktopLosslessStage.PREPARING) }
        LaunchedEffect(state.kind, state.stage, state.error) {
            if (state.stage != DesktopLosslessStage.PREPARING || state.error != null) {
                showPreparing = true
            } else {
                delay(PREPARING_DEBOUNCE_MS)
                showPreparing = true
            }
        }
        if (!showPreparing) return@let

        val queuePrefix = if (state.queueTotal > 1) "(${state.queueIndex}/${state.queueTotal}) " else ""
        val interrupted = state.error == null && (
            state.stage == DesktopLosslessStage.POPUP_BLOCKED ||
                state.stage == DesktopLosslessStage.POPUP_CLOSED ||
                state.stage == DesktopLosslessStage.TAB_CLOSED ||
                state.stage == DesktopLosslessStage.BROWSER_DISCONNECTED ||
                state.stage == DesktopLosslessStage.BROWSER_UNREACHABLE
            )
        val hintText = when (state.stage) {
            DesktopLosslessStage.PREPARING ->
                DesktopStrings["d_lossless_preparing", "Connecting to the verification service…"]
            DesktopLosslessStage.WAITING_BROWSER ->
                DesktopStrings["d_lossless_browser_hint", "Complete the Cloudflare check in your browser. Griffin finishes by itself."]
            DesktopLosslessStage.POPUP_BLOCKED ->
                DesktopStrings["d_lossless_popup_blocked_hint", "Your browser blocked the popup. Press 'Open the check' in the browser tab."]
            DesktopLosslessStage.POPUP_CLOSED ->
                DesktopStrings["d_lossless_popup_closed_hint", "The verification popup was closed. Click 'Reopen browser' below to continue."]
            DesktopLosslessStage.TAB_CLOSED ->
                DesktopStrings["d_lossless_tab_closed_hint", "The verification tab was closed. Click 'Reopen browser' to open it again."]
            DesktopLosslessStage.BROWSER_DISCONNECTED ->
                DesktopStrings["d_lossless_disconnected_hint", "Lost connection to the browser tab. Reopen the browser or copy the link into another browser."]
            DesktopLosslessStage.BROWSER_UNREACHABLE ->
                DesktopStrings["d_lossless_unreachable_hint", "Browser didn't open? Reopen it below or copy the link into another browser."]
            DesktopLosslessStage.EXCHANGING ->
                DesktopStrings["d_lossless_exchanging", "Verified! Saving your session…"]
        }

        AlertDialog(
            onDismissRequest = {},
            title = {
                Text(queuePrefix + DesktopStrings.format("lossless_verify_title", state.kind.label, fallback = "Verify %1\$s"))
            },
            text = {
                Column {
                    Text(
                        text = hintText,
                        color = if (interrupted) WARNING_TEXT_COLOR else Color.Unspecified,
                    )
                    Spacer(Modifier.height(12.dp))
                    if (state.error == null && !interrupted) {
                        CircularProgressIndicator(color = DesktopAccent)
                    } else if (state.error != null) {
                        Text(state.error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
            },
            confirmButton = {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (state.error != null) {
                        TextButton(onClick = DesktopLosslessVerifier::retryCurrent) {
                            Text(DesktopStrings["try_again", "Try again"])
                        }
                    } else if (state.relayUrl != null && state.stage != DesktopLosslessStage.EXCHANGING) {
                        TextButton(
                            onClick = {
                                if (DesktopLosslessVerifier.copyRelayUrl()) {
                                    DesktopPlayerHost.showMessage(
                                        DesktopStrings["d_lossless_link_copied", "Verification link copied"],
                                    )
                                }
                            },
                        ) {
                            Text(DesktopStrings["d_lossless_copy_link", "Copy link"])
                        }
                        TextButton(onClick = { DesktopLosslessVerifier.reopenBrowser() }) {
                            Text(DesktopStrings["d_lossless_reopen_browser", "Reopen browser"])
                        }
                    }
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        val cancelled = DesktopLosslessVerifier.dismiss(suppressAutoVerify = true)
                        if (!DesktopLossless.autoVerify.value) {
                            cancelled.filter { !DesktopLossless.verified(it) }.forEach { k ->
                                latestConfigs.value.firstOrNull { it.kind == k && it.enabled }?.let { currentOnSwitchOff(it) }
                            }
                        }
                    },
                ) {
                    Text(DesktopStrings["cancel", "Cancel"])
                }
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

private val WARNING_TEXT_COLOR = Color(0xFFFCA5A5)
private const val PREPARING_DEBOUNCE_MS = 350L
private const val CHECK_EVERY_MS = 5 * 60_000L
