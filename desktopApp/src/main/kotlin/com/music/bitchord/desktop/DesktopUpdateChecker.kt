package com.music.bitchord.desktop

import com.music.bitchord.data.runCatchingCancellable
import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Looks at the repo's "latest release" on GitHub once per launch and says whether it is newer
 * than the running build. The installer is not run from here: the dialog opens the asset in the
 * browser, so the user installs it the way they installed the first one.
 *
 * GitHub's "latest" skips pre-releases and drafts, so a `-beta` desktop build is only ever
 * nudged toward a published release.
 */
internal object DesktopUpdateChecker {

    data class UpdateInfo(
        val version: String,
        val releaseUrl: String,
        /** The installer for this platform, or null when the release has none. */
        val downloadUrl: String?,
        val notes: String?,
    )

    private const val LATEST_RELEASE_URL =
        // KO: Griffin Desktop's own releases (the Android app's are in Daechil/Griffin).
        "https://api.github.com/repos/Daechil/Griffin-Desktop/releases/latest"

    val currentVersion: String = System.getProperty("bitchord.version") ?: "1.8-beta1"

    private val json = Json { ignoreUnknownKeys = true }

    suspend fun check(): UpdateInfo? = runCatchingCancellable {
        val response = DesktopHttp.client.get(LATEST_RELEASE_URL) {
            timeout {
                requestTimeoutMillis = 15_000
                connectTimeoutMillis = 10_000
            }
            header("Accept", "application/vnd.github+json")
        }
        if (!response.status.isSuccess()) return@runCatchingCancellable null
        val release = json.parseToJsonElement(response.bodyAsText()) as? JsonObject
            ?: return@runCatchingCancellable null
        val tag = release["tag_name"]?.jsonPrimitive?.contentOrNull ?: return@runCatchingCancellable null
        val url = release["html_url"]?.jsonPrimitive?.contentOrNull ?: return@runCatchingCancellable null
        val latest = tag.removePrefix("v")
        if (!isNewer(latest, currentVersion)) return@runCatchingCancellable null
        // Offer a release only when it has this platform's installer.
        val installer = installerUrl(release) ?: return@runCatchingCancellable null
        UpdateInfo(
            version = latest,
            releaseUrl = url,
            downloadUrl = installer,
            notes = release["body"]?.jsonPrimitive?.contentOrNull,
        )
    }.getOrNull()

    /**
     * The release names its files `BitChord-<version>-windows-x64-setup.exe` and
     * `BitChord-<version>-linux-x86_64.AppImage` (see .github/workflows/release.yml); match on the
     * platform part so a version change does not matter.
     */
    private fun installerUrl(release: JsonObject): String? {
        val suffixes = when {
            DesktopPlatform.isWindows -> listOf("-windows-x64-setup.exe")
            DesktopPlatform.isLinux -> listOf(".AppImage", "-linux-amd64.deb")
            else -> return null
        }
        val assets = release["assets"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
        for (suffix in suffixes) {
            val hit = assets.firstOrNull { asset ->
                asset["name"]?.jsonPrimitive?.contentOrNull?.endsWith(suffix, ignoreCase = true) == true &&
                    asset["state"]?.jsonPrimitive?.contentOrNull == "uploaded"
            }
            hit?.get("browser_download_url")?.jsonPrimitive?.contentOrNull?.let { return it }
        }
        return null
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
