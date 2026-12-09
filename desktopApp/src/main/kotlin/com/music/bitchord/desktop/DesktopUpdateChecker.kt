package com.music.bitchord.desktop

import com.music.bitchord.data.runCatchingCancellable
import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import java.net.URI

/**
 * Looks at the repo's releases on GitHub and says whether one is newer than the running build.
 * Downloading and installing it is [DesktopSelfUpdater]'s job.
 *
 * GitHub's "latest" skips pre-releases and drafts, so the beta channel reads the release list.
 */
internal object DesktopUpdateChecker {

    data class UpdateInfo(
        val version: String,
        val releaseUrl: String,
        /** The installer for this platform, or null when the release has none. */
        val downloadUrl: String?,
        val notes: String?,
        val assetName: String? = null,
        val assetSha256: String? = null,
        val assetSize: Long? = null,
        val isMsi: Boolean = false,
        val isPreRelease: Boolean = false,
    )

    sealed interface CheckResult {
        data object UpToDate : CheckResult
        data class Found(val info: UpdateInfo) : CheckResult
        data class Failed(val message: String, val rateLimited: Boolean = false) : CheckResult
    }

    // KO: Griffin Desktop's own releases (the Android app's are in Daechil/Griffin).
    private const val RELEASES_URL = "https://api.github.com/repos/Daechil/Griffin-Desktop/releases"

    private const val KEY_AUTO_UPDATE = "auto_update_enabled"
    private const val KEY_BETA_UPDATES = "beta_updates"

    val currentVersion: String = System.getProperty("bitchord.version") ?: "1.8-beta1"

    private val json = Json { ignoreUnknownKeys = true }

    private val _autoUpdateEnabled =
        MutableStateFlow(DesktopPersistence().string(KEY_AUTO_UPDATE).toBooleanStrictOrNull() ?: true)
    val autoUpdateEnabled: StateFlow<Boolean> = _autoUpdateEnabled

    // Unset follows the running build: a beta keeps getting betas.
    private val _betaUpdates = MutableStateFlow(
        DesktopPersistence().string(KEY_BETA_UPDATES).toBooleanStrictOrNull() ?: isPreReleaseVersion(currentVersion),
    )
    val betaUpdates: StateFlow<Boolean> = _betaUpdates

    fun setAutoUpdateEnabled(enabled: Boolean) {
        DesktopPersistence().saveString(KEY_AUTO_UPDATE, enabled.toString())
        _autoUpdateEnabled.value = enabled
    }

    fun setBetaUpdates(enabled: Boolean) {
        DesktopPersistence().saveString(KEY_BETA_UPDATES, enabled.toString())
        _betaUpdates.value = enabled
    }

    suspend fun check(): UpdateInfo? = (checkDetailed() as? CheckResult.Found)?.info

    suspend fun checkDetailed(): CheckResult = runCatchingCancellable {
        val beta = betaUpdates.value
        val response = DesktopHttp.client.get(if (beta) "$RELEASES_URL?per_page=15" else "$RELEASES_URL/latest") {
            timeout {
                requestTimeoutMillis = 15_000
                connectTimeoutMillis = 10_000
            }
            header("Accept", "application/vnd.github+json")
        }
        val status = response.status.value
        when {
            // "latest" answers 404 until the first stable release is published.
            status == 404 && !beta -> CheckResult.UpToDate
            !response.status.isSuccess() -> CheckResult.Failed(
                "HTTP $status",
                rateLimited = status == 429 ||
                    (status == 403 && response.headers["X-RateLimit-Remaining"] == "0"),
            )
            else -> {
                val body = json.parseToJsonElement(response.bodyAsText())
                val releases = if (beta) body.jsonArray.mapNotNull { it as? JsonObject } else listOf(body.jsonObject)
                newestOf(releases, currentVersion)?.let { CheckResult.Found(it) } ?: CheckResult.UpToDate
            }
        }
    }.getOrElse { CheckResult.Failed(it.message ?: it.javaClass.simpleName) }

    /** The highest published version above [currentVersion] that has this platform's installer. */
    internal fun newestOf(
        releases: List<JsonObject>,
        currentVersion: String,
        suffixes: List<String> = installerSuffixes(),
    ): UpdateInfo? = releases
        .mapNotNull { updateFrom(it, currentVersion, suffixes) }
        .reduceOrNull { best, next -> if (isNewer(next.version, best.version)) next else best }

    private fun updateFrom(release: JsonObject, currentVersion: String, suffixes: List<String>): UpdateInfo? {
        if (release.text("draft") == "true") return null
        val version = release.text("tag_name")?.removePrefix("v") ?: return null
        val url = release.text("html_url") ?: return null
        if (!isNewer(version, currentVersion)) return null
        // Offer a release only when it has this platform's installer.
        val assets = (release["assets"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
        val asset = selectInstallerAsset(assets, suffixes) ?: return null
        val name = asset.text("name") ?: return null
        return UpdateInfo(
            version = version,
            releaseUrl = url,
            downloadUrl = asset.text("browser_download_url") ?: return null,
            notes = release.text("body"),
            assetName = name,
            assetSha256 = asset.text("digest")?.takeIf { it.startsWith("sha256:") }
                ?.removePrefix("sha256:")?.takeIf { hex -> hex.length == 64 && hex.all { it.digitToIntOrNull(16) != null } },
            assetSize = asset.text("size")?.toLongOrNull(),
            isMsi = name.endsWith(".msi", ignoreCase = true),
            isPreRelease = release.text("prerelease") == "true" || isPreReleaseVersion(version),
        )
    }

    /** MSI first on Windows: it is the one that can upgrade itself without questions. */
    private fun installerSuffixes(): List<String> = when {
        DesktopPlatform.isWindows -> listOf("-windows-x64.msi", "-windows-x64-setup.exe")
        DesktopPlatform.isLinux -> listOf(".AppImage", "-linux-amd64.deb")
        else -> emptyList()
    }

    /** The release names its files after the platform (see .github/workflows); suffix order is preference. */
    internal fun selectInstallerAsset(
        assets: List<JsonObject>,
        suffixes: List<String> = installerSuffixes(),
    ): JsonObject? = suffixes.firstNotNullOfOrNull { suffix ->
        assets.firstOrNull { asset ->
            asset.text("name")?.endsWith(suffix, ignoreCase = true) == true && asset.text("state") == "uploaded"
        }
    }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

    internal fun isPreReleaseVersion(version: String): Boolean = parse(version)?.preRelease?.isNotEmpty() == true

    /** HTTPS to this repo's releases, or to the hosts GitHub serves release files from. */
    internal fun isAllowedDownloadUrl(url: String): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        val host = uri.host?.lowercase() ?: return false
        if (!uri.scheme.equals("https", ignoreCase = true) || uri.userInfo != null) return false
        return when (host) {
            "github.com" -> uri.path.orEmpty().let { path ->
                path.startsWith("/Daechil/Griffin-Desktop/releases/", ignoreCase = true) && ".." !in path.split('/')
            }
            "objects.githubusercontent.com", "release-assets.githubusercontent.com" -> true
            else -> false
        }
    }

    private data class Parsed(
        val core: List<Long>,
        val preRelease: List<String>,
    )

    private fun parse(raw: String): Parsed? {
        val normalized = raw.trim()
            .removePrefix("v")
            .removePrefix("V")
            .substringBefore('+')
        if (normalized.isEmpty()) return null
        val dash = normalized.indexOf('-')
        val base = if (dash >= 0) normalized.substring(0, dash) else normalized
        val coreSegments = base.split('.')
        if (coreSegments.isEmpty()) return null
        val core = coreSegments.map { segment ->
            if (segment.isEmpty() || !segment.all(Char::isDigit)) return null
            segment.toLongOrNull() ?: return null
        }
        val preRelease = if (dash >= 0) {
            val suffix = normalized.substring(dash + 1)
            if (suffix.isEmpty()) return null
            val identifiers = suffix.split('.')
            if (identifiers.any { it.isEmpty() }) return null
            identifiers
        } else {
            emptyList()
        }
        return Parsed(core, preRelease)
    }

    private fun comparePreRelease(a: List<String>, b: List<String>): Int {
        if (a.isEmpty() && b.isEmpty()) return 0
        // Stable release (no pre-release identifiers) always beats a pre-release of the same core.
        if (a.isEmpty()) return 1
        if (b.isEmpty()) return -1
        for (i in 0 until minOf(a.size, b.size)) {
            val left = a[i]
            val right = b[i]
            if (left == right) continue
            val leftNum = left.takeIf { it.all(Char::isDigit) }?.toBigIntegerOrNull()
            val rightNum = right.takeIf { it.all(Char::isDigit) }?.toBigIntegerOrNull()
            val cmp = when {
                leftNum != null && rightNum != null -> leftNum.compareTo(rightNum)
                // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric.
                leftNum != null -> -1
                rightNum != null -> 1
                else -> left.compareTo(right)
            }
            if (cmp != 0) return cmp
        }
        // SemVer 2.0.0 §11.4.4: a larger set of pre-release fields has higher precedence.
        return a.size.compareTo(b.size)
    }

    /**
     * SemVer comparison: compares numeric core segments first, then optional `-pre.release`
     * identifiers (numeric segments numerically, non-numeric lexically, stable > pre-release).
     * Returns `false` if either version string is malformed.
     */
    internal fun isNewer(latest: String, current: String): Boolean {
        val l = parse(latest) ?: return false
        val c = parse(current) ?: return false
        for (i in 0 until maxOf(l.core.size, c.core.size)) {
            val a = l.core.getOrElse(i) { 0L }
            val b = c.core.getOrElse(i) { 0L }
            if (a != b) return a > b
        }
        return comparePreRelease(l.preRelease, c.preRelease) > 0
    }
}
