package com.music.bitchord.desktop

import com.music.bitchord.data.Http
import com.music.bitchord.playback.smart.BeatTracker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * Automix's beat/downbeat ONNX model, fetched on demand instead of riding inside every installer.
 *
 * Mirrors Android's `AutomixModels`: kept in `~/.local/share/bitchord/analysis` (same folder used
 * by earlier unpacked builds, so existing installs keep their copy without re-downloading). Until
 * the verified file is on disk, [BeatTracker] sees [FileNotFoundException] and degrades gracefully
 * to plain signal autocorrelation while Automix switches on and downloads in the background.
 */
internal object DesktopAutomixModels {

    data class Model(
        val fileName: String,
        val bytes: Long,
        val sha256: String,
    )

    val BEAT = Model(
        fileName = BeatTracker.MODEL_ASSET,
        bytes = 23_138_816L,
        sha256 = "7801f9c1adfd5ff193f37ececa3320bf1fda1ddee2bf7de341cea4c25ffd0acd",
    )

    internal var activeModel: Model = BEAT

    /** Total size shown in Settings while offering / fetching the Automix model. */
    val totalBytes: Long get() = activeModel.bytes

    private val DEFAULT_DOWNLOAD_URLS = listOf(
        "https://github.com/Daechil/Griffin-Desktop/releases/latest/download/model_${BEAT.fileName}",
        "https://github.com/kushagrasinghx/BitChord/releases/latest/download/model_${BEAT.fileName}",
    )

    internal var downloadUrls: List<String> = DEFAULT_DOWNLOAD_URLS

    internal var modelDirProvider: () -> File = { DesktopAnalysisRuntime.analysisHome() }

    /** Allows local dev runs & unit tests to use `app/src/main/assets` directly when present. */
    internal var allowLocalAssetFallback: Boolean = true

    internal var httpClientProvider: () -> OkHttpClient = { Http.transportClient }

    sealed interface State {
        data object Ready : State
        data object Missing : State
        data class Downloading(val fraction: Float) : State
        data object Failed : State
    }

    private val _state = MutableStateFlow<State>(State.Missing)
    val state: StateFlow<State> = _state.asStateFlow()

    private const val RETRY_AFTER_MS = 2 * 60_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private var job: Job? = null
    private var failedAtMs: Long = 0L

    /** Inspects the local model directory and sets initial availability state. */
    fun install() {
        synchronized(lock) {
            if (isPresent()) {
                _state.value = State.Ready
            } else if (job?.isActive != true) {
                _state.value = State.Missing
            }
        }
    }

    /** Starts fetching when the listener enables Automix and the model is not yet on disk. */
    fun syncAutomixEnabled(enabled: Boolean) {
        if (enabled) request(force = true)
    }

    /** Manual download or retry from Settings. */
    fun download() = request(force = true)

    /** Deletes the downloaded model (and any partial file) to reclaim disk space. */
    fun delete(): Boolean {
        val current = activeModel
        synchronized(lock) {
            if (job?.isActive == true) return false
            val target = targetFile()
            target.delete()
            File(target.parentFile, "${current.fileName}.part").delete()
            failedAtMs = 0L
            _state.value = State.Missing
        }
        DesktopTrackLog.log("automix: model deleted")
        return true
    }

    /**
     * Returns the on-disk path for [asset], triggering a background download when missing.
     */
    fun path(asset: String = activeModel.fileName): String {
        val current = activeModel
        if (asset != current.fileName) {
            throw FileNotFoundException("$asset is not used on desktop")
        }
        val target = targetFile()
        if (target.isFile && target.length() == current.bytes) {
            _state.value = State.Ready
            return target.absolutePath
        }
        if (allowLocalAssetFallback) {
            localCheckoutAsset(asset)?.let { return it.absolutePath }
        }
        request(force = false)
        throw FileNotFoundException("${current.fileName} has not been downloaded yet")
    }

    private fun targetFile(): File = File(modelDirProvider(), activeModel.fileName)

    private fun isPresent(): Boolean {
        val file = targetFile()
        return file.isFile && file.length() == activeModel.bytes
    }

    private fun localCheckoutAsset(fileName: String): File? {
        val candidates = listOf(
            File("app/src/main/assets/$fileName"),
            File("../app/src/main/assets/$fileName"),
        )
        return candidates.firstOrNull { it.isFile && it.length() == activeModel.bytes }
    }

    private fun request(force: Boolean) {
        synchronized(lock) {
            if (job?.isActive == true) return
            if (isPresent()) {
                _state.value = State.Ready
                return
            }
            val now = System.currentTimeMillis()
            if (!force && failedAtMs != 0L && now - failedAtMs < RETRY_AFTER_MS) return
            job = scope.launch { fetchMissing() }
        }
    }

    private fun fetchMissing() {
        val current = activeModel
        _state.value = State.Downloading(0f)
        try {
            fetch(current) { read ->
                _state.value = State.Downloading((read.toFloat() / current.bytes.toFloat()).coerceIn(0f, 1f))
            }
            synchronized(lock) { failedAtMs = 0L }
            _state.value = State.Ready
            DesktopTrackLog.log("automix: model ready")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            DesktopTrackLog.log("automix: model download failed: ${e.message}")
            synchronized(lock) { failedAtMs = System.currentTimeMillis() }
            _state.value = State.Failed
        }
    }

    private fun fetch(model: Model, progress: (Long) -> Unit) {
        val target = targetFile()
        target.parentFile?.mkdirs()
        val part = File(target.parentFile, "${model.fileName}.part")
        val client = httpClientProvider()
        var lastError: IOException? = null

        for (url in downloadUrls) {
            try {
                part.delete()
                val request = Request.Builder().url(url).build()
                DesktopTrackLog.log("automix: fetching ${model.fileName} from $url")
                client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) {
                        throw IOException("HTTP ${response.code} for ${model.fileName}")
                    }
                    val body = response.body
                    val digest = MessageDigest.getInstance("SHA-256")
                    var read = 0L
                    body.byteStream().use { input ->
                        part.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var lastReport = 0L
                            while (true) {
                                val n = input.read(buffer)
                                if (n < 0) break
                                output.write(buffer, 0, n)
                                digest.update(buffer, 0, n)
                                read += n
                                if (read > model.bytes) {
                                    throw IOException("${model.fileName} is larger than expected ($read > ${model.bytes})")
                                }
                                if (read - lastReport >= 256 * 1024) {
                                    lastReport = read
                                    progress(read)
                                }
                            }
                        }
                    }
                    val hash = digest.digest().joinToString("") { "%02x".format(it) }
                    if (read != model.bytes || hash != model.sha256) {
                        throw IOException("${model.fileName} failed verification ($read bytes, sha256=$hash)")
                    }
                }
                Files.move(part.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
                progress(model.bytes)
                return
            } catch (e: CancellationException) {
                part.delete()
                throw e
            } catch (e: Exception) {
                part.delete()
                lastError = (e as? IOException) ?: IOException(e.message ?: "download failed", e)
            }
        }
        throw lastError ?: IOException("No download URLs configured for ${model.fileName}")
    }

    internal fun resetForTest(
        dir: File = DesktopAnalysisRuntime.analysisHome(),
        urls: List<String> = DEFAULT_DOWNLOAD_URLS,
        allowFallback: Boolean = true,
        client: OkHttpClient = Http.transportClient,
        model: Model = BEAT,
    ) {
        val previous = synchronized(lock) {
            val existing = job
            job = null
            existing
        }
        previous?.cancel()
        activeModel = model
        modelDirProvider = { dir }
        downloadUrls = urls
        allowLocalAssetFallback = allowFallback
        httpClientProvider = { client }
        failedAtMs = 0L
        install()
    }
}
