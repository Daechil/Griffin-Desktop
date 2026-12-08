package com.music.bitchord.desktop

import com.music.bitchord.data.lyrics.LyricsTranslation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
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
        val isEmpty: Boolean get() = inputTokens == 0L && outputTokens == 0L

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

    private val json = Json { ignoreUnknownKeys = true }
    private var store: DesktopPersistence? = null
    private var monthProvider: () -> String = { YearMonth.now().toString() }

    private val _usage = MutableStateFlow(Usage(monthProvider()))
    val usage: StateFlow<Usage> get() = _usage

    private val _monthlyLimitUsd = MutableStateFlow(DEFAULT_LIMIT_USD)
    /** 0.0 means no limit. */
    val monthlyLimitUsd: StateFlow<Double> get() = _monthlyLimitUsd

    /** Reads the stored tallies and limit. A null [store] keeps everything in memory (tests). */
    @Synchronized
    fun install(store: DesktopPersistence?, monthProvider: () -> String = { YearMonth.now().toString() }) {
        this.store = store
        this.monthProvider = monthProvider
        val raw = store?.string(KEY_USAGE, "").orEmpty()
        _usage.value = raw.takeIf(String::isNotBlank)
            ?.let { runCatching { json.decodeFromString<Usage>(it) }.getOrNull() }
            ?: Usage(monthProvider())
        _monthlyLimitUsd.value = store?.string(KEY_LIMIT, "")?.toDoubleOrNull()
            ?.takeIf { it >= 0.0 && it.isFinite() } ?: DEFAULT_LIMIT_USD
        rolledOver()
    }

    @Synchronized
    fun record(model: String, inputTokens: Long, outputTokens: Long) {
        if (inputTokens <= 0L && outputTokens <= 0L) return
        val now = rolledOver()
        save(
            now.copy(
                inputByModel = now.inputByModel + (model to (now.inputByModel[model] ?: 0L) + inputTokens.coerceAtLeast(0L)),
                outputByModel = now.outputByModel + (model to (now.outputByModel[model] ?: 0L) + outputTokens.coerceAtLeast(0L)),
            ),
        )
    }

    @Synchronized
    fun recordSearch(searches: Int) {
        if (searches > 0) record(WEB_SEARCH_MODEL, searches.toLong(), 0L)
    }

    @Synchronized
    fun setMonthlyLimitUsd(limitUsd: Double) {
        val clean = limitUsd.takeIf { it >= 0.0 && it.isFinite() } ?: 0.0
        _monthlyLimitUsd.value = clean
        store?.saveString(KEY_LIMIT, clean.toString())
    }

    /** Clears this month's tallies; last month's figure stays. */
    @Synchronized
    fun resetCurrentMonth() {
        save(Usage(monthProvider(), previousMonthUsd = rolledOver().previousMonthUsd))
    }

    @Synchronized
    fun isOverBudget(): Boolean {
        val cap = _monthlyLimitUsd.value
        return cap > 0.0 && rolledOver().estimatedUsd() >= cap
    }

    /** This month's usage, starting a fresh month (with the finished one's cost kept) when it has turned. */
    private fun rolledOver(): Usage {
        val current = _usage.value
        val month = monthProvider()
        if (current.month == month) return current
        // Only the month just before carries over; an older one is no longer "last month".
        val previous = runCatching { YearMonth.parse(current.month) == YearMonth.parse(month).minusMonths(1) }.getOrDefault(false)
        return Usage(month, previousMonthUsd = if (previous) current.estimatedUsd() else null).also(::save)
    }

    private fun save(usage: Usage) {
        _usage.value = usage
        store?.saveString(KEY_USAGE, json.encodeToString(usage))
    }

    private const val KEY_USAGE = "ko_claude_usage"
    private const val KEY_LIMIT = "ko_claude_monthly_limit_usd"
}
