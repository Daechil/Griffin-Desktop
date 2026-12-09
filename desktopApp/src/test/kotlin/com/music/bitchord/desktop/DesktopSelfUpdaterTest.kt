package com.music.bitchord.desktop

import java.nio.file.Files
import java.security.MessageDigest
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DesktopSelfUpdaterTest {

    @Test
    fun versionsCannotEscapeTheStagingFolder() {
        val safe = DesktopSelfUpdater.sanitizeVersion("../..\\2.0.0/&x")
        assertFalse(safe.contains("..") || safe.contains('/') || safe.contains('\\') || safe.contains('&'), safe)
        assertEquals("2.0.0-beta.1", DesktopSelfUpdater.sanitizeVersion("2.0.0-beta.1"))
    }

    @Test
    fun unsafeCmdCharactersAreDetected() {
        "\"\r\n&|<>^%".forEach { assertTrue(DesktopSelfUpdater.hasUnsafeCmdChars("C:\\a${it}b")) }
        assertFalse(DesktopSelfUpdater.hasUnsafeCmdChars("C:\\Users\\홍 길동 (a)\\Griffin.exe"))
    }

    @Test
    fun installModeNeedsAnInstalledLauncherAndAnMsi() {
        fun mode(
            file: String = "Griffin-2.msi",
            windows: Boolean = true,
            jpackage: String? = "2.0.1",
            exe: String? = "C:\\Users\\a\\AppData\\Local\\Griffin\\griffin.EXE",
            exists: Boolean = true,
            sha: String? = "a".repeat(64),
        ) = DesktopSelfUpdater.detectInstallMode(
            file, sha, windows, jpackage, exe, "c:/users/a/appdata/local/",
        ) { exists }

        assertEquals(DesktopSelfUpdater.InstallMode.WINDOWS_MSI, mode())
        val external = DesktopSelfUpdater.InstallMode.WINDOWS_EXTERNAL
        assertEquals(external, mode(jpackage = null))
        assertEquals(external, mode(exe = "C:\\jdk\\bin\\java.exe"))
        assertEquals(external, mode(exists = false))
        assertEquals(external, mode(file = "Griffin-2.exe"))
        val browser = DesktopSelfUpdater.InstallMode.BROWSER_ONLY
        assertEquals(browser, mode(windows = false))
        // Portable copies, wherever they sit.
        assertEquals(browser, mode(exe = "C:\\App\\Griffin.exe"))
        assertEquals(browser, mode(exe = "C:\\Users\\a\\AppData\\Local\\Griffin-portable\\Griffin.exe"))
        // No published hash, nothing to run.
        assertEquals(browser, mode(sha = null))
        assertEquals(browser, mode(file = "Griffin-2.exe", sha = null))
    }

    @Test
    fun onlyAFailedInstallOfANewerVersionIsReported() {
        val directory = Files.createTempDirectory("griffin-result")
        try {
            val old = directory.resolve("apply-result-2.0.0.txt")
            Files.writeString(old, "2.0.0|1603\r\n")
            assertFalse(runBlocking { DesktopSelfUpdater.reportFailedApply("2.0.0", directory) })
            assertFalse(Files.exists(old))
            Files.writeString(directory.resolve("apply-result-3.0.0.txt"), "3.0.0|timeout\r\n")
            assertTrue(runBlocking { DesktopSelfUpdater.reportFailedApply("2.0.0", directory) })
            assertTrue(DesktopSelfUpdater.state.value is DesktopSelfUpdater.State.Failed)
            assertEquals(emptyList(), directory.toFile().list().orEmpty().toList())
        } finally {
            DesktopSelfUpdater.resetStateForTest()
            directory.toFile().deleteRecursively()
        }
    }

    @Test
    fun applyScriptWaitsInstallsAndRelaunches() {
        val script = DesktopSelfUpdater.buildWindowsApplyScript(
            111, 222, "C:\\t\\a.msi", "C:\\t\\a.log", "C:\\g\\Griffin.exe", "C:\\t\\r.txt", "2.0.0",
        )
        assertTrue(script.contains("chcp 65001"))
        assertTrue(script.contains("PID eq 111") && script.contains("PID eq 222"))
        assertTrue(script.contains("if %tries% geq 30 goto timeout"))
        assertTrue(script.contains(":timeout") && script.substringAfter(":timeout").contains("goto end").not())
        listOf("tasklist.exe", "findstr.exe", "ping.exe", "msiexec.exe").forEach {
            assertTrue(script.contains("%SystemRoot%\\System32\\$it "), it)
        }
        val timeout = script.substringAfter("\r\n:timeout")
        assertTrue(timeout.contains(">\"C:\\t\\r.txt\" echo 2.0.0^|timeout"))
        assertTrue(timeout.contains("start \"\" \"C:\\g\\Griffin.exe\""))
        assertTrue(script.contains(">\"C:\\t\\r.txt\" echo 2.0.0^|%code%"))
        assertTrue(script.contains("msiexec.exe /i \"C:\\t\\a.msi\" /passive /norestart"))
        assertTrue(script.contains("==\"0\" goto success") && script.contains("==\"3010\" goto success"))
        // Cancel (1602) falls through: relaunch, and the installer is deleted only after :success.
        val failure = script.substringAfter("==\"3010\" goto success").substringBefore(":success")
        assertTrue(failure.contains("start \"\" \"C:\\g\\Griffin.exe\""))
        assertFalse(failure.contains("del "))
        val successBlock = script.substringAfter("\r\n:success").substringBefore(":timeout")
        assertTrue(successBlock.contains("del \"C:\\t\\a.msi\"") && successBlock.contains("goto end"))
        assertFalse(DesktopSelfUpdater.buildWindowsApplyScript(111, 0, "m", "l", "e", "r", "v").contains("PID eq 0"))
    }

    @Test
    fun autoApplyRequiresMsiPublishedSha256AndFirstAttempt() {
        val msi = DesktopSelfUpdater.InstallMode.WINDOWS_MSI
        val sha = "a".repeat(64)
        assertTrue(DesktopSelfUpdater.isAutoApplyEligible(msi, sha, null, "2.0.0-beta.4"))
        assertTrue(DesktopSelfUpdater.isAutoApplyEligible(msi, sha, "2.0.0-beta.3", "2.0.0-beta.4"))
        assertFalse(DesktopSelfUpdater.isAutoApplyEligible(msi, null, null, "2.0.0-beta.4"))
        assertFalse(DesktopSelfUpdater.isAutoApplyEligible(msi, sha, "2.0.0-beta.4", "2.0.0-beta.4"))
        assertFalse(
            DesktopSelfUpdater.isAutoApplyEligible(
                DesktopSelfUpdater.InstallMode.WINDOWS_EXTERNAL,
                sha,
                null,
                "2.0.0-beta.4",
            ),
        )
    }

    @Test
    fun cancelDownloadRestoresAvailableAndDefersVersion() {
        val info = DesktopUpdateChecker.UpdateInfo(
            version = "2.0.0-beta.4",
            releaseUrl = "https://github.com/Daechil/Griffin-Desktop/releases/tag/v2.0.0-beta.4",
            downloadUrl = "https://github.com/Daechil/Griffin-Desktop/releases/download/v2.0.0-beta.4/Griffin.msi",
            notes = null,
            assetName = "Griffin.msi",
            assetSha256 = "b".repeat(64),
            assetSize = 1024L,
            isMsi = true,
            isPreRelease = true,
        )
        try {
            DesktopSelfUpdater.setDownloadingForTest(info)
            DesktopSelfUpdater.cancelDownload()
            val state = DesktopSelfUpdater.state.value
            assertTrue(state is DesktopSelfUpdater.State.Available)
            assertEquals(info, state.info)
            assertEquals("2.0.0-beta.4", DesktopSelfUpdater.deferredVersion.value)
            assertFalse(DesktopSelfUpdater.dialogOpen.value)
        } finally {
            DesktopSelfUpdater.resetStateForTest()
        }
    }

    @Test
    fun integrityFailureDeletesTheFile() {
        val directory = Files.createTempDirectory("griffin-verify")
        try {
            val bytes = "installer".toByteArray()
            val hash = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
            val file = directory.resolve("a.msi")
            Files.write(file, bytes)
            assertTrue(DesktopSelfUpdater.verifyFileIntegrity(file, bytes.size.toLong(), hash))
            assertTrue(Files.exists(file))
            assertFalse(DesktopSelfUpdater.verifyFileIntegrity(file, 1L, hash))
            assertFalse(Files.exists(file))
            Files.write(file, bytes)
            assertFalse(DesktopSelfUpdater.verifyFileIntegrity(file, bytes.size.toLong(), "0".repeat(64)))
            assertFalse(Files.exists(file))
        } finally {
            directory.toFile().deleteRecursively()
        }
    }

    @Test
    fun cleanupKeepsOnlyNewerInstallers() {
        val directory = Files.createTempDirectory("griffin-clean")
        try {
            listOf(
                "Griffin-1.0.0.msi", "Griffin-2.0.0.exe", "Griffin-3.0.0.msi",
                "Griffin-3.0.0.msi.part", "old.log", "new.cmd",
            ).forEach { Files.createFile(directory.resolve(it)) }
            directory.resolve("old.log").toFile().setLastModified(0L)
            runBlocking { DesktopSelfUpdater.cleanupStaleInstallers("2.0.0", directory) }
            assertEquals(setOf("Griffin-3.0.0.msi", "new.cmd"), directory.toFile().list().orEmpty().toSet())
        } finally {
            directory.toFile().deleteRecursively()
        }
    }
}
