package com.music.bitchord.desktop

import com.music.bitchord.data.Http
import java.awt.Desktop
import java.io.File
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import javax.swing.SwingUtilities
import kotlin.coroutines.resumeWithException
import kotlin.system.exitProcess
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response

/**
 * Downloads a newer installer, verifies it, and on an installed Windows build applies it and
 * starts the app again. Work runs in its own scope so leaving a screen does not stop a download.
 */
internal object DesktopSelfUpdater {

    enum class InstallMode { WINDOWS_MSI, WINDOWS_EXTERNAL, BROWSER_ONLY }

    sealed interface State {
        data object Idle : State
        data object Checking : State
        data class UpToDate(val checkedAtMs: Long) : State
        data class Available(val info: DesktopUpdateChecker.UpdateInfo) : State
        data class Downloading(
            val info: DesktopUpdateChecker.UpdateInfo,
            val downloadedBytes: Long,
            val totalBytes: Long?,
            val fraction: Float?,
        ) : State
        data class Ready(
            val info: DesktopUpdateChecker.UpdateInfo,
            val file: Path,
            val installMode: InstallMode,
            val autoApplyEligible: Boolean,
        ) : State
        data class Applying(val info: DesktopUpdateChecker.UpdateInfo) : State
        data class Failed(val info: DesktopUpdateChecker.UpdateInfo?, val message: String) : State
    }

    // A version gets one unattended install: after a cancelled or failed one the relaunched app
    // must not count down into the same installer again.
    private const val KEY_APPLY_ATTEMPTED = "update_apply_attempted"
    private const val STALE_SCRIPT_MS = 24 * 60 * 60 * 1000L

    private val _state = MutableStateFlow<State>(State.Idle)
    val state: StateFlow<State> = _state

    private val _dialogOpen = MutableStateFlow(false)
    val dialogOpen: StateFlow<Boolean> = _dialogOpen

    /** The version the listener said "later" (or cancelled) to. */
    private val _deferredVersion = MutableStateFlow<String?>(null)
    val deferredVersion: StateFlow<String?> = _deferredVersion

    internal var stagingDirOverride: Path? = null

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private val partLock = Any()

    private val downloadClient by lazy {
        Http.transportClient.newBuilder()
            .readTimeout(60, TimeUnit.SECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }

    private fun stagingDir(): Path =
        stagingDirOverride ?: Path.of(System.getProperty("java.io.tmpdir"), "griffin-updates")

    fun openDialog() {
        _dialogOpen.value = true
    }

    /** Hides the dialog; a running download goes on and brings it back when it is ready. */
    fun hideDialog() {
        _dialogOpen.value = false
    }

    fun later(version: String) {
        _deferredVersion.value = version
        hideDialog()
    }

    private fun show(state: State, version: String) {
        _state.value = state
        _dialogOpen.value = _deferredVersion.value != version
    }

    private fun fail(info: DesktopUpdateChecker.UpdateInfo?, message: String, open: Boolean = true) {
        _state.value = State.Failed(info, message)
        _dialogOpen.value = open
    }

    /** One job at a time. [replace] cancels the running one; the new one starts once it is gone. */
    @Synchronized
    private fun runJob(replace: Boolean = false, block: suspend CoroutineScope.() -> Unit) {
        if (_state.value is State.Applying) return
        val previous = job
        if (previous?.isActive == true && !replace) return
        previous?.cancel()
        job = scope.launch {
            previous?.join()
            block()
        }
    }

    /** [replace] is for a changed channel, where whatever is in flight is the wrong build. */
    fun checkAndAutoDownload(manual: Boolean = false, replace: Boolean = false) {
        if (manual) _deferredVersion.value = null
        runJob(replace) {
            _state.value = State.Checking
            val result = DesktopUpdateChecker.checkDetailed()
            ensureActive()
            when (result) {
                DesktopUpdateChecker.CheckResult.UpToDate ->
                    _state.value = State.UpToDate(System.currentTimeMillis())
                is DesktopUpdateChecker.CheckResult.Failed -> fail(
                    null,
                    if (result.rateLimited) {
                        DesktopStrings["d_update_rate_limited", "GitHub is limiting requests. Try again later."]
                    } else {
                        DesktopStrings["d_update_check_failed", "Couldn't check for updates. Try again later."]
                    },
                    open = manual,
                )
                is DesktopUpdateChecker.CheckResult.Found -> {
                    val info = result.info
                    if (DesktopPlatform.isWindows && DesktopUpdateChecker.autoUpdateEnabled.value &&
                        info.downloadUrl != null
                    ) {
                        download(info, openWhileDownloading = manual)
                    } else {
                        show(State.Available(info), info.version)
                    }
                }
            }
        }
    }

    /** The dialog's "download" and "try again". */
    fun startDownload(info: DesktopUpdateChecker.UpdateInfo) {
        _deferredVersion.value = null
        if (!DesktopPlatform.isWindows || info.downloadUrl == null) {
            DesktopExternalLinks.open(info.downloadUrl ?: info.releaseUrl)
            hideDialog()
            return
        }
        runJob { download(info, openWhileDownloading = true) }
    }

    @Synchronized
    fun cancelDownload() {
        val current = _state.value as? State.Downloading ?: return
        job?.cancel()
        later(current.info.version)
        _state.value = State.Available(current.info)
    }

    internal fun setDownloadingForTest(info: DesktopUpdateChecker.UpdateInfo) {
        _deferredVersion.value = null
        _dialogOpen.value = false
        _state.value = State.Downloading(info, 0L, info.assetSize, info.assetSize?.let { 0f })
    }

    internal fun resetStateForTest() {
        _state.value = State.Idle
        _dialogOpen.value = false
        _deferredVersion.value = null
    }

    internal fun isAutoApplyEligible(
        mode: InstallMode,
        assetSha256: String?,
        attemptedVersion: String?,
        targetVersion: String,
    ): Boolean = mode == InstallMode.WINDOWS_MSI &&
        assetSha256 != null &&
        attemptedVersion != targetVersion

    private suspend fun download(info: DesktopUpdateChecker.UpdateInfo, openWhileDownloading: Boolean) {
        try {
            val url = requireNotNull(info.downloadUrl)
            val dir = withContext(Dispatchers.IO) { Files.createDirectories(stagingDir()) }
            val extension = if (info.isMsi) "msi" else "exe"
            val target = dir.resolve("Griffin-${sanitizeVersion(info.version)}.$extension")
            val reusable = (info.assetSize != null || info.assetSha256 != null) && Files.exists(target) &&
                verifyFileIntegrity(target, info.assetSize, info.assetSha256)
            if (!reusable) {
                val starting = State.Downloading(info, 0, info.assetSize, info.assetSize?.let { 0f })
                if (openWhileDownloading) {
                    show(starting, info.version)
                } else {
                    _state.value = starting
                }
                check(DesktopUpdateChecker.isAllowedDownloadUrl(url)) { "Blocked download URL" }
                fetch(info, url, target)
            }
            // Throws if cancelled meanwhile, so a cancel is not overwritten by Ready.
            withContext(Dispatchers.IO) { ensureActive() }
            val mode = detectInstallMode(target.fileName.toString())
            val attempted = DesktopPersistence().string(KEY_APPLY_ATTEMPTED)
            val autoApplyEligible = isAutoApplyEligible(mode, info.assetSha256, attempted, info.version)
            show(
                State.Ready(info, target, mode, autoApplyEligible),
                info.version,
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            fail(info, DesktopStrings["d_update_download_failed", "The download failed or the file didn't verify."])
        }
    }

    private suspend fun fetch(info: DesktopUpdateChecker.UpdateInfo, url: String, target: Path): Unit =
        suspendCancellableCoroutine { continuation ->
            val call = downloadClient.newCall(Request.Builder().url(url).build())
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    // A cancelled attempt may still be closing its .part when the next one starts.
                    continuation.resumeWith(
                        runCatching { synchronized(partLock) { response.use { save(info, call, it, target) } } },
                    )
                }
            })
        }

    private fun save(info: DesktopUpdateChecker.UpdateInfo, call: Call, response: Response, target: Path) {
        if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
        if (!DesktopUpdateChecker.isAllowedDownloadUrl(response.request.url.toString())) {
            throw IOException("Blocked redirect")
        }
        val part = target.resolveSibling("${target.fileName}.part")
        try {
            val total = info.assetSize ?: response.body.contentLength().takeIf { it > 0 }
            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            var publishedAt = System.nanoTime()
            var publishedFraction = 0f
            response.body.byteStream().use { input ->
                Files.newOutputStream(part).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        if (call.isCanceled()) throw IOException("Cancelled")
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        downloaded += read
                        val fraction = total?.let { (downloaded.toFloat() / it).coerceAtMost(1f) }
                        val now = System.nanoTime()
                        if (now - publishedAt >= 100_000_000L ||
                            (fraction != null && fraction - publishedFraction >= 0.01f)
                        ) {
                            publishedAt = now
                            publishedFraction = fraction ?: 0f
                            // Only over an earlier progress: never over a cancel.
                            _state.update {
                                if (it is State.Downloading && !call.isCanceled()) {
                                    State.Downloading(info, downloaded, total, fraction)
                                } else {
                                    it
                                }
                            }
                        }
                    }
                }
            }
            if (!verifyFileIntegrity(part, info.assetSize, info.assetSha256, digest.hex())) {
                throw IOException("Integrity check failed")
            }
            try {
                Files.move(part, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(part, target, StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            Files.deleteIfExists(part)
        }
    }

    private fun MessageDigest.hex(): String = digest().joinToString("") { "%02x".format(it) }

    /** Checks whatever of size and hash the release published; a file that fails is deleted. */
    internal fun verifyFileIntegrity(file: Path, size: Long?, sha256: String?, actualSha256: String? = null): Boolean {
        val ok = runCatching {
            (size == null || Files.size(file) == size) &&
                (sha256 == null || sha256.equals(actualSha256 ?: hashOf(file), ignoreCase = true))
        }.getOrDefault(false)
        if (!ok) runCatching { Files.deleteIfExists(file) }
        return ok
    }

    private fun hashOf(file: Path): String {
        val digest = MessageDigest.getInstance("SHA-256")
        Files.newInputStream(file).use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.hex()
    }

    internal fun sanitizeVersion(version: String): String =
        version.replace(Regex("[^A-Za-z0-9._-]"), "_").replace("..", "_")

    internal fun hasUnsafeCmdChars(path: String): Boolean = path.any { it in "\"\r\n&|<>^%" }

    internal fun detectInstallMode(
        downloadFileName: String,
        isWindows: Boolean = DesktopPlatform.isWindows,
        jpackageAppVersion: String? = System.getProperty("jpackage.app-version"),
        executable: String? = currentExecutable(),
        exists: (String) -> Boolean = { File(it).isFile },
    ): InstallMode = when {
        !isWindows -> InstallMode.BROWSER_ONLY
        jpackageAppVersion != null && executable != null && isLauncher(executable) && exists(executable) &&
            downloadFileName.endsWith(".msi", ignoreCase = true) -> InstallMode.WINDOWS_MSI
        else -> InstallMode.WINDOWS_EXTERNAL
    }

    private fun currentExecutable(): String? = ProcessHandle.current().info().command().orElse(null)

    private fun isLauncher(path: String): Boolean =
        path.substringAfterLast('\\').substringAfterLast('/').equals("Griffin.exe", ignoreCase = true)

    internal fun buildWindowsApplyScript(
        currentPid: Long,
        parentPid: Long,
        msiPath: String,
        logPath: String,
        exePath: String,
    ): String {
        val waits = listOf(currentPid, parentPid).filter { it > 0 }
            .map { "tasklist /FI \"PID eq $it\" /NH | findstr /C:\" $it \" >nul && goto busy" }
        val relaunch = "if exist \"$exePath\" start \"\" \"$exePath\""
        val lines = listOf("@echo off", "chcp 65001 >nul", "set /a tries=0", ":wait") + waits + listOf(
            "goto ready",
            ":busy",
            "set /a tries+=1",
            "if %tries% geq 30 goto timeout",
            "ping -n 2 127.0.0.1 >nul",
            "goto wait",
            ":ready",
            "ping -n 2 127.0.0.1 >nul",
            "msiexec.exe /i \"$msiPath\" /passive /norestart /L*v \"$logPath\"",
            "set \"code=%ERRORLEVEL%\"",
            "if \"%code%\"==\"0\" goto success",
            "if \"%code%\"==\"3010\" goto success",
            // 1602 is a cancel; that and any failure keep the installer and give the app back.
            relaunch,
            "goto end",
            ":success",
            relaunch,
            "del \"$msiPath\"",
            "goto end",
            ":timeout",
            "echo Timed out waiting for Griffin to exit.",
            ":end",
            "del \"%~f0\"",
        )
        return lines.joinToString("\r\n", postfix = "\r\n")
    }

    /** Installs the [State.Ready] file. [onBeforeExit] runs only once the installer script is running. */
    fun applyReady(onBeforeExit: () -> Unit) {
        val ready = _state.value as? State.Ready ?: return
        val info = ready.info
        when (ready.installMode) {
            InstallMode.BROWSER_ONLY -> {
                DesktopExternalLinks.open(info.downloadUrl ?: info.releaseUrl)
                later(info.version)
            }
            InstallMode.WINDOWS_EXTERNAL -> {
                later(info.version)
                scope.launch { openInstaller(ready) }
            }
            InstallMode.WINDOWS_MSI -> {
                // The countdown and the button can both arrive; one of them wins.
                if (!_state.compareAndSet(ready, State.Applying(info))) return
                _dialogOpen.value = true
                scope.launch {
                    runCatching { startApplyScript(ready) }
                        .onSuccess { started ->
                            if (started) {
                                SwingUtilities.invokeLater {
                                    onBeforeExit()
                                    exitProcess(0)
                                }
                            } else {
                                later(info.version)
                                _state.value = ready.copy(autoApplyEligible = false)
                                openInstaller(ready)
                            }
                        }
                        .onFailure {
                            fail(info, DesktopStrings["d_update_apply_failed", "Couldn't start the installer."])
                        }
                }
            }
        }
    }

    private fun openInstaller(ready: State.Ready) {
        runCatching { Desktop.getDesktop().open(ready.file.toFile()) }
            .onFailure { DesktopExternalLinks.open(ready.info.releaseUrl) }
    }

    /** False when a path cannot be written into a batch file safely. */
    private fun startApplyScript(ready: State.Ready): Boolean {
        // The temp folder is not ours alone: check the file again right before running it.
        check(verifyFileIntegrity(ready.file, ready.info.assetSize, ready.info.assetSha256))
        val exe = requireNotNull(currentExecutable())
        val dir = ready.file.toAbsolutePath().parent
        val version = sanitizeVersion(ready.info.version)
        val msi = ready.file.toAbsolutePath().toString()
        val log = dir.resolve("msi-$version.log").toString()
        if (listOf(msi, log, exe).any(::hasUnsafeCmdChars)) return false
        val current = ProcessHandle.current()
        // jpackage runs a launcher Griffin.exe above the JVM one; both hold files open.
        val parentPid = current.parent()
            .filter { parent -> parent.info().command().map(::isLauncher).orElse(false) }
            .map { it.pid() }
            .orElse(0L)
        val script = dir.resolve("apply-griffin-update-$version.cmd")
        Files.writeString(script, buildWindowsApplyScript(current.pid(), parentPid, msi, log, exe))
        DesktopPersistence().saveStringNow(KEY_APPLY_ATTEMPTED, ready.info.version)
        // By relative name: cmd /c mangles a quoted path with parentheses in it.
        ProcessBuilder("cmd.exe", "/c", ".\\${script.fileName}")
            .directory(dir.toFile())
            .redirectInput(ProcessBuilder.Redirect.from(File("NUL")))
            .redirectErrorStream(true)
            .redirectOutput(dir.resolve("apply-launcher-$version.log").toFile())
            .start()
        return true
    }

    suspend fun cleanupStaleInstallers(
        currentVersion: String = DesktopUpdateChecker.currentVersion,
        directory: Path = stagingDir(),
    ): Unit = withContext(Dispatchers.IO) {
        val now = System.currentTimeMillis()
        directory.toFile().listFiles().orEmpty().filter { it.isFile }.forEach { file ->
            val stale = when (file.extension.lowercase()) {
                "part" -> true
                // Aged only: the script that just relaunched us may still be running.
                "cmd", "log" -> now - file.lastModified() > STALE_SCRIPT_MS
                "msi", "exe" -> file.name.startsWith("Griffin-") && !DesktopUpdateChecker.isNewer(
                    file.nameWithoutExtension.removePrefix("Griffin-"),
                    currentVersion,
                )
                else -> false
            }
            if (stale) file.delete()
        }
    }
}
