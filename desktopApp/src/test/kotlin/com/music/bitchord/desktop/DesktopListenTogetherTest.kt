package com.music.bitchord.desktop

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class DesktopListenTogetherTest {

    @Test
    fun `server address is canonicalized before it is persisted`() {
        assertEquals(
            "https://party.example.com/base",
            DesktopListenTogether.normalizeServerUrl(" PARTY.Example.com/base/ ").getOrThrow(),
        )
        assertEquals("", DesktopListenTogether.normalizeServerUrl("  ").getOrThrow())
    }

    @Test
    fun `unsafe or ambiguous server addresses are rejected`() {
        listOf(
            "ftp://party.example.com",
            "https://user:pass@party.example.com",
            "https://party.example.com?secret=yes",
            "https://party.example.com/#fragment",
            "https://party.example.com/a/../b",
            "party example.com",
            "https://party.example.com:99999",
        ).forEach { address ->
            assertTrue(
                DesktopListenTogether.normalizeServerUrl(address).isFailure,
                "$address should not be accepted",
            )
        }
    }

    // KO: an invite opens the page of the server the party is on; only upstream's uses upstream's.
    @Test
    fun `an invite links to the page of the party's own server`() {
        val griffin = "https://griffin-music.party"
        val upstream = DesktopListenTogether.UPSTREAM_SERVER
        val upstreamPage = com.music.bitchord.data.listentogether.JamInvite.url("ABC123")
        assertEquals("$griffin/invite/ABC123", DesktopListenTogether.inviteUrlFor("abc123", null, griffin))
        assertEquals("$griffin/invite/ABC123", DesktopListenTogether.inviteUrlFor("abc123", "$griffin/", griffin))
        assertEquals(upstreamPage, DesktopListenTogether.inviteUrlFor("ABC123", upstream, griffin))
        assertEquals(upstreamPage, DesktopListenTogether.inviteUrlFor("ABC123", null, upstream))
        assertEquals(upstreamPage, DesktopListenTogether.inviteUrlFor("ABC123", null, ""))
        assertEquals("https://party.example.com/invite/ABC123", DesktopListenTogether.inviteUrlFor("ABC123", "https://party.example.com", griffin))
    }

    @Test
    fun `a pasted invite link from any server gives its code`() {
        assertEquals("ABC123", DesktopListenTogether.inviteCode("https://griffin-music.party/invite/abc123"))
        assertEquals("ABC123", DesktopListenTogether.inviteCode(" https://griffin-music.party/invite/ABC123?noapp=1 "))
        assertEquals("ABC123", DesktopListenTogether.inviteCode("https://party.example.com/base/invite/ABC123"))
        assertEquals(null, DesktopListenTogether.inviteCode("ABC123"))
        assertEquals(null, DesktopListenTogether.inviteCode("https://griffin-music.party/invite/ABC12"))
        assertEquals(null, DesktopListenTogether.inviteCode("https://griffin-music.party/invite/ABC1234"))
    }

    @Test
    fun `default party server falls back to griffin server when unset`() {
        assertEquals(
            DesktopListenTogether.GRIFFIN_DEFAULT_SERVER,
            DesktopListenTogether.resolveDefaultServer(null),
        )
        assertEquals(
            DesktopListenTogether.GRIFFIN_DEFAULT_SERVER,
            DesktopListenTogether.resolveDefaultServer("  "),
        )
        assertEquals(
            "https://custom.example.com",
            DesktopListenTogether.resolveDefaultServer(" https://custom.example.com/ "),
        )
        assertTrue(DesktopListenTogether.hasServer)
    }
}
