package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.LyricsTranslation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.time.YearMonth

/**
 * KO: what Claude has been asked this month, in tokens per model, and the monthly limit — the phone's
 * `AppSettings.claudeUsage` / `claudeMonthlyCap`, on the desktop. Rolls over by itself when the month
 * changes, keeping last month's figure for comparison.
 */
internal object DesktopClaudeUsage {

    const val WEB_SEARCH_MODEL = "web_search"
    const val DEFAULT_LIMIT_USD = 5.0

    @Serializable
    data class Usage(
        /** "2026-11": the month the tallies belong to. */
        val month: String,
        val inputByModel: Map<String, Long> = emptyMap(),
        val outputByModel: Map<String, Long> = emptyMap(),
        val previousMonthUsd: Double? = null,
    ) {
        /** Tokens sent at the full input price: not searches, and not what the prompt cache read or wrote. */
        val inputTokens: Long get() = inputByModel.filterKeys { model ->
            val unbatched = model.removeSuffix(LyricsTranslation.BATCH_MODEL_SUFFIX)
            unbatched != WEB_SEARCH_MODEL && LyricsTranslation.baseModel(model) == unbatched
        }.values.sum()
        val outputTokens: Long get() = outputByModel.values.sum()
        val isEmpty: Boolean
            get() = inputByModel.values.all { it <= 0L } && outputByModel.values.all { it <= 0L }

        /** The list price of this month's tokens, in dollars. */
        fun estimatedUsd(): Double = (inputByModel.keys + outputByModel.keys).sumOf { model ->
            val (inPrice, outPrice) = pricePerMillion(model)
            (inputByModel[model] ?: 0L) * inPrice / 1_000_000.0 + (outputByModel[model] ?: 0L) * outPrice / 1_000_000.0
        }
    }

    /** Dollars per million input and output tokens, by model; Haiku's rates for anything unknown. */
    fun pricePerMillion(model: String): Pair<Double, Double> {
        if (model.endsWith(LyricsTranslation.BATCH_MODEL_SUFFIX)) {
            val (input, output) = pricePerMillion(model.removeSuffix(LyricsTranslation.BATCH_MODEL_SUFFIX))
            return input / 2 to output / 2
        }
        // Read back from the prompt cache: a tenth of the input price, a twentieth on Sonnet.
        if (model.endsWith(LyricsTranslation.CACHE_READ_SUFFIX)) {
            val base = model.removeSuffix(LyricsTranslation.CACHE_READ_SUFFIX)
            val factor = if (base == LyricsTranslation.CLAUDE_SONNET) 0.05 else 0.1
            return pricePerMillion(base).first * factor to 0.0
        }
        // Written to it for five minutes: a quarter more than the input price.
        if (model.endsWith(LyricsTranslation.CACHE_WRITE_SUFFIX)) {
            return pricePerMillion(model.removeSuffix(LyricsTranslation.CACHE_WRITE_SUFFIX)).first * 1.25 to 0.0
        }
        return when (model) {
            LyricsTranslation.CLAUDE_SONNET -> 2.0 to 10.0
            // $10 per 1,000 searches, tallied one per search as if a token.
            WEB_SEARCH_MODEL -> 10_000.0 to 0.0
            else -> 0.10 to 0.50
        }
    }

    private sealed interface PendingWrite {
        val target: DesktopPersistence
        val key: String
        val seq: Long
        fun encode(): String

        data class UsageWrite(
            override val target: DesktopPersistence,
            override val seq: Long,
            val usage: Usage,
        ) : PendingWrite {
            override val key: String get() = KEY_USAGE
            override fun encode(): String = json.encodeToString(usage)
        }

        data class LimitWrite(
            override val target: DesktopPersistence,
            override val seq: Long,
            val limit: Double,
        ) : PendingWrite {
            override val key: String get() = KEY_LIMIT
            override fun encode(): String = limit.toString()
        }
    }

    private val json = Json { ignoreUnknownKeys = true }
    private val stateLock = Any()
    private var store: DesktopPersistence? = null
    private var monthProvider: () -> String = { YearMonth.now().toString() }
    private var writeSeq: Long = 0L

    @OptIn(ExperimentalCoroutinesApi::class)
    private val ioDispatcher = Dispatchers.IO.limitedParallelism(1)
    private val ioScope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val pendingLock = Any()
    private val ioExecutionLock = Any()
    private val pendingWrites = LinkedHashMap<Pair<DesktopPersistence, String>, PendingWrite>()
    private var drainScheduled = false

    private val _usage = MutableStateFlow(Usage(monthProvider()))
    val usage: StateFlow<Usage> get() = _usage

    private val _monthlyLimitUsd = MutableStateFlow(DEFAULT_LIMIT_USD)
    /** 0.0 means no limit. */
    val monthlyLimitUsd: StateFlow<Double> get() = _monthlyLimitUsd

    init {
        runCatching {
            Runtime.getRuntime().addShutdownHook(
                Thread(
                    {
                        try {
                            flush()
                        } catch (_: LinkageError) {
                            // Gradle's test worker URLClassLoader may already be closing at VM exit.
                        }
                    },
                    "griffin-claude-usage-flush",
                ),
            )
        }
    }

    /** Reads the stored tallies and limit. A null [store] keeps everything in memory (tests). */
    fun install(store: DesktopPersistence?, monthProvider: () -> String = { YearMonth.now().toString() }) {
        val pending = synchronized(stateLock) {
            this.store = store
            this.monthProvider = monthProvider
            val raw = store?.string(KEY_USAGE, "").orEmpty()
            _usage.value = raw.takeIf(String::isNotBlank)
                ?.let { runCatching { json.decodeFromString<Usage>(it) }.getOrNull() }
                ?: Usage(monthProvider())
            _monthlyLimitUsd.value = store?.string(KEY_LIMIT, "")?.toDoubleOrNull()
                ?.takeIf { it >= 0.0 && it.isFinite() } ?: DEFAULT_LIMIT_USD
            rolledOverLocked().second
        }
        pending?.let(::enqueueWrite)
    }

    fun record(model: String, inputTokens: Long, outputTokens: Long) {
        if (inputTokens <= 0L && outputTokens <= 0L) return
        val pending = synchronized(stateLock) {
            val now = rolledOverLocked().first
            commitUsageLocked(
                now.copy(
                    inputByModel = now.inputByModel + (model to (now.inputByModel[model] ?: 0L) + inputTokens.coerceAtLeast(0L)),
                    outputByModel = now.outputByModel + (model to (now.outputByModel[model] ?: 0L) + outputTokens.coerceAtLeast(0L)),
                ),
            )
        }
        pending?.let(::enqueueWrite)
    }

    fun recordSearch(searches: Int) {
        if (searches > 0) record(WEB_SEARCH_MODEL, searches.toLong(), 0L)
    }

    fun setMonthlyLimitUsd(limitUsd: Double) {
        val clean = limitUsd.takeIf { it >= 0.0 && it.isFinite() } ?: 0.0
        val pending = synchronized(stateLock) {
            _monthlyLimitUsd.value = clean
            val target = store ?: return@synchronized null
            PendingWrite.LimitWrite(target, ++writeSeq, clean)
        }
        pending?.let(::enqueueWrite)
    }

    /** Clears this month's tallies; last month's figure stays. */
    fun resetCurrentMonth() {
        val pending = synchronized(stateLock) {
            val now = rolledOverLocked().first
            commitUsageLocked(Usage(monthProvider(), previousMonthUsd = now.previousMonthUsd))
        }
        pending?.let(::enqueueWrite)
    }

    /** Checks whether the calendar month has turned and updates [usage] if a rollover occurred. */
    fun refreshMonth(): Usage {
        val (current, pending) = synchronized(stateLock) {
            rolledOverLocked()
        }
        pending?.let(::enqueueWrite)
        return current
    }

    fun isOverBudget(): Boolean {
        val (overBudget, pending) = synchronized(stateLock) {
            val cap = _monthlyLimitUsd.value
            val (now, rolloverWrite) = rolledOverLocked()
            (cap > 0.0 && now.estimatedUsd() >= cap) to rolloverWrite
        }
        pending?.let(::enqueueWrite)
        return overBudget
    }

    /** Synchronously drains any queued persistence writes onto the backing [DesktopPersistence]. */
    fun flush() {
        drainPendingWrites()
    }

    /** This month's usage, starting a fresh month (with the finished one's cost kept) when it has turned. */
    private fun rolledOverLocked(): Pair<Usage, PendingWrite?> {
        val current = _usage.value
        val month = monthProvider()
        if (current.month == month) return current to null
        // Only the month just before carries over; an older one is no longer "last month".
        val previous = runCatching { YearMonth.parse(current.month) == YearMonth.parse(month).minusMonths(1) }.getOrDefault(false)
        val rolled = Usage(month, previousMonthUsd = if (previous) current.estimatedUsd() else null)
        return rolled to commitUsageLocked(rolled)
    }

    private fun commitUsageLocked(usage: Usage): PendingWrite? {
        _usage.value = usage
        val target = store ?: return null
        return PendingWrite.UsageWrite(target, ++writeSeq, usage)
    }

    private fun enqueueWrite(write: PendingWrite) {
        val shouldLaunch = synchronized(pendingLock) {
            val slot = write.target to write.key
            val existing = pendingWrites[slot]
            if (existing == null || write.seq >= existing.seq) {
                pendingWrites[slot] = write
            }
            if (!drainScheduled) {
                drainScheduled = true
                true
            } else {
                false
            }
        }
        if (shouldLaunch) {
            ioScope.launch { drainPendingWrites() }
        }
    }

    private fun drainPendingWrites() {
        synchronized(ioExecutionLock) {
            while (true) {
                val batch = synchronized(pendingLock) {
                    if (pendingWrites.isEmpty()) {
                        drainScheduled = false
                        return
                    }
                    pendingWrites.values.toList().also { pendingWrites.clear() }
                }
                batch.forEach { write ->
                    runCatching { write.target.saveString(write.key, write.encode()) }
                }
            }
        }
    }

    private const val KEY_USAGE = "ko_claude_usage"
    private const val KEY_LIMIT = "ko_claude_monthly_limit_usd"
}
