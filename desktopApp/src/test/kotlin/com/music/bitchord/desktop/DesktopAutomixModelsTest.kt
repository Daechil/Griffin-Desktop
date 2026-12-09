package com.music.bitchord.desktop

import com.music.bitchord.playback.smart.BeatTracker
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.io.File
import java.io.FileNotFoundException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.Files
import java.security.MessageDigest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DesktopAutomixModelsTest {

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private inline fun withModelSandbox(
        payload: ByteArray,
        handler: (server: HttpServer, port: Int, dir: File, model: DesktopAutomixModels.Model) -> Unit,
    ) {
        val dir = Files.createTempDirectory("automix-model-test-").toFile()
        val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
        val model = DesktopAutomixModels.Model(
            fileName = BeatTracker.MODEL_ASSET,
            bytes = payload.size.toLong(),
            sha256 = sha256(payload),
        )
        try {
            server.start()
            handler(server, server.address.port, dir, model)
        } finally {
            server.stop(0)
            DesktopAutomixModels.resetForTest()
            dir.deleteRecursively()
        }
    }

    @Test
    fun `downloads from loopback fallback URL, verifies sha256, and deletes cleanly`(): Unit = runBlocking {
        val payload = ByteArray(1024) { (it % 251).toByte() }
        withModelSandbox(payload) { server, port, dir, model ->
            server.createContext("/bad") { ex ->
                val bad = ByteArray(payload.size) { 0x55 }
                ex.sendResponseHeaders(200, bad.size.toLong())
                ex.responseBody.use { it.write(bad) }
            }
            server.createContext("/good") { ex ->
                ex.sendResponseHeaders(200, payload.size.toLong())
                ex.responseBody.use { it.write(payload) }
            }

            DesktopAutomixModels.resetForTest(
                dir = dir,
                urls = listOf(
                    "http://127.0.0.1:$port/bad",
                    "http://127.0.0.1:$port/good",
                ),
                allowFallback = false,
                model = model,
            )
            assertEquals(DesktopAutomixModels.State.Missing, DesktopAutomixModels.state.value)

            DesktopAutomixModels.download()
            withTimeout(5_000) {
                while (DesktopAutomixModels.state.value !is DesktopAutomixModels.State.Ready) {
                    delay(20)
                }
            }

            val downloaded = File(dir, model.fileName)
            assertTrue(downloaded.isFile)
            assertEquals(payload.size.toLong(), downloaded.length())
            assertFalse(File(dir, "${model.fileName}.part").exists())
            assertEquals(downloaded.absolutePath, DesktopAutomixModels.path(model.fileName))

            assertTrue(DesktopAutomixModels.delete())
            assertFalse(downloaded.exists())
            assertEquals(DesktopAutomixModels.State.Missing, DesktopAutomixModels.state.value)
        }
    }

    @Test
    fun `corrupt payload fails all URLs without leaving partial file`(): Unit = runBlocking {
        val payload = ByteArray(512) { it.toByte() }
        withModelSandbox(payload) { server, port, dir, model ->
            server.createContext("/oversized") { ex ->
                val big = ByteArray(payload.size + 64) { 1 }
                ex.sendResponseHeaders(200, big.size.toLong())
                ex.responseBody.use { it.write(big) }
            }
            server.createContext("/err") { ex ->
                ex.sendResponseHeaders(500, -1)
                ex.close()
            }

            DesktopAutomixModels.resetForTest(
                dir = dir,
                urls = listOf(
                    "http://127.0.0.1:$port/oversized",
                    "http://127.0.0.1:$port/err",
                ),
                allowFallback = false,
                model = model,
            )

            DesktopAutomixModels.download()
            withTimeout(5_000) {
                while (DesktopAutomixModels.state.value != DesktopAutomixModels.State.Failed) {
                    delay(20)
                }
            }

            assertFalse(File(dir, model.fileName).exists())
            assertFalse(File(dir, "${model.fileName}.part").exists())
        }
    }

    @Test
    fun `path triggers download and throws FileNotFoundException while missing`() {
        val dir = Files.createTempDirectory("automix-missing-test-").toFile()
        try {
            DesktopAutomixModels.resetForTest(
                dir = dir,
                urls = emptyList(),
                allowFallback = false,
            )
            assertFailsWith<FileNotFoundException> {
                DesktopAutomixModels.path(BeatTracker.MODEL_ASSET)
            }
            assertFailsWith<FileNotFoundException> {
                DesktopAutomixModels.path("unused_model.onnx")
            }
        } finally {
            DesktopAutomixModels.resetForTest()
            dir.deleteRecursively()
        }
    }

    @Test
    fun `path resolves checkout asset fallback when enabled and missing in user dir`() {
        val checkoutAsset = listOf(
            File("app/src/main/assets/${BeatTracker.MODEL_ASSET}"),
            File("../app/src/main/assets/${BeatTracker.MODEL_ASSET}"),
        ).firstOrNull { it.isFile } ?: return

        val dir = Files.createTempDirectory("automix-fallback-test-").toFile()
        try {
            DesktopAutomixModels.resetForTest(
                dir = dir,
                urls = emptyList(),
                allowFallback = true,
            )
            val resolved = DesktopAutomixModels.path(BeatTracker.MODEL_ASSET)
            assertEquals(checkoutAsset.absolutePath, resolved)
        } finally {
            DesktopAutomixModels.resetForTest()
            dir.deleteRecursively()
        }
    }
}
