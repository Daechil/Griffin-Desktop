package com.music.bitchord.desktop

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class DesktopModulesQuickJsTest {

    @Test
    fun `async function with await fetch and atob works under QuickJS`() = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.start()
        try {
            val port = server.address.port
            server.createContext("/index.json") { exchange ->
                val bytes = """{"category:music":[{"id":"qjs","name":"QuickJsMod","download":"mod.js"}]}""".toByteArray()
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            server.createContext("/data.json") { exchange ->
                val bytes = """{"title":"Night Drive","artist":"Griffin","token":"dGVzdA=="}""".toByteArray()
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            server.createContext("/mod.js") { exchange ->
                val js = """
                    module.exports = {
                      searchTracks: async function(query, limit, ctx) {
                        const res = await fetch("data.json", {
                          method: "POST",
                          headers: { "X-Query": query },
                          body: JSON.stringify({ q: query, l: limit })
                        });
                        const data = res.json();
                        return {
                          tracks: [{ id: "id-1", title: data.title + " " + atob(data.token) + " " + String(query), artist: data.artist }],
                          total: limit
                        };
                      },
                      getTrackStreamUrl: function(id, quality) {
                        return { streamUrl: "http://127.0.0.1:$port/stream.flac", track: { audioQuality: quality } };
                      }
                    };
                """.trimIndent()
                val bytes = js.toByteArray()
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }

            val config = DesktopSourceConfig(
                id = "qjs-test",
                kind = DesktopSourceKind.CUSTOM_MODULE,
                label = "QuickJS test",
                baseUrl = "http://127.0.0.1:$port/index.json",
            )
            val tracks = DesktopModuleSource.search(config, "check\nline\"1\"", 3).getOrThrow()
            assertEquals(1, tracks.size)
            val song = (tracks.single() as com.music.bitchord.data.model.SearchResult.Track).song
            assertEquals("Night Drive test check\nline\"1\"", song.title)

            val stream = DesktopModuleSource.stream(config, song, "LOSSLESS").getOrThrow()
            assertEquals("http://127.0.0.1:$port/stream.flac", stream?.url)
        } finally {
            DesktopModuleSource.close()
            server.stop(0)
        }
    }

    @Test
    fun `DesktopModuleEngine handles sync return, context JSON object, missing function, and rejected promise`() {
        val js = """
            module.exports = {
              searchTracks: function(query, limit) {
                if (query === "fail") {
                  return Promise.reject(new Error("boom-reject"));
                }
                if (query === "sync") {
                  return "sync-ok:" + limit;
                }
                return Promise.resolve({ tracks: [{ id: "1", title: "resolved-" + query }] });
              }
            };
        """.trimIndent()
        val manager = DesktopModuleManager(
            fetchText = { url ->
                when {
                    url.endsWith("/index.json") -> DesktopHttpResponse(
                        200,
                        """{"category:music":[{"id":"m","name":"M","download":"m.js"}]}""",
                        emptyMap(),
                    )
                    else -> DesktopHttpResponse(200, js, emptyMap())
                }
            },
            registerShutdownHook = false,
        )
        val module = DesktopSpineModule(id = "m", name = "M", download = "m.js")
        val indexUrl = "https://example.invalid/index.json"
        try {
            runBlocking {
                val resolved = manager.call(module, indexUrl, "searchTracks", listOf("any", 5)).getOrThrow()
                assertTrue(resolved.contains("resolved-any"), resolved)

                val sync = manager.call(module, indexUrl, "searchTracks", listOf("sync", 7)).getOrThrow()
                assertEquals("sync-ok:7", sync)

                val err = manager.call(module, indexUrl, "searchTracks", listOf("fail", 1))
                assertTrue(err.isFailure)
                assertTrue(err.exceptionOrNull()?.message?.contains("boom-reject") == true)

                val missing = manager.call(module, indexUrl, "getTrackStreamUrl", listOf("1"))
                assertTrue(missing.isFailure)
                assertTrue(missing.exceptionOrNull()?.message?.contains("not a function") == true)
            }
        } finally {
            manager.close()
        }
    }

    @Test
    fun `DesktopModuleEngine rejects invalid exports and cleans up cleanly`() {
        assertFailsWith<IllegalStateException> {
            DesktopModuleEngine("var x = 1;", "https://example.invalid/").close()
        }
        assertFailsWith<IllegalStateException> {
            DesktopModuleEngine("throw new Error('bad init');", "https://example.invalid/").close()
        }
    }

    @Test
    fun `DesktopModuleEngine parses JSON args safely via Json`() {
        val js = """
            module.exports = {
              searchTracks: function(query, count) {
                return JSON.stringify({ q: query, count: count });
              }
            };
        """.trimIndent()
        val engine = DesktopModuleEngine(js, "https://example.invalid/")
        try {
            val out = engine.call("searchTracks", listOf("hello \"world\" \${1+1}", 42))
            val obj = Json.parseToJsonElement(out).jsonObject
            assertEquals("hello \"world\" \${1+1}", obj["q"]?.jsonPrimitive?.content)
            assertEquals(42, obj["count"]?.jsonPrimitive?.content?.toInt())
        } finally {
            engine.close()
        }
    }
}
