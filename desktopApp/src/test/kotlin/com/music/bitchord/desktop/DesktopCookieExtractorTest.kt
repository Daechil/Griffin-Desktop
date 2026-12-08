package com.music.bitchord.desktop

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class DesktopCookieExtractorTest {

    @Test
    fun `extracts plain cookie header with or without Cookie prefix`() {
        val raw = "SID=aaa; SAPISID=bbb; __Secure-3PAPISID=ccc"
        assertEquals(raw, DesktopCookieExtractor.extract(raw))
        assertEquals(raw, DesktopCookieExtractor.extract("Cookie: $raw"))
        assertEquals(raw, DesktopCookieExtractor.extract("cookie:   $raw  "))
    }

    @Test
    fun `extracts cookie from bash cURL -b and -H flags`() {
        val curlB = """
            curl 'https://music.youtube.com/youtubei/v1/browse' \
              -H 'accept: */*' \
              -b 'SID=aaa; SAPISID=12345/AbCdEf; HSID=xyz' \
              -H 'user-agent: Mozilla/5.0'
        """.trimIndent()
        assertEquals("SID=aaa; SAPISID=12345/AbCdEf; HSID=xyz", DesktopCookieExtractor.extract(curlB))

        val curlH = """
            curl 'https://music.youtube.com/youtubei/v1/browse' \
              -H 'Cookie: SID=aaa; SAPISID=99999/XyZ' \
              -H 'origin: https://music.youtube.com'
        """.trimIndent()
        assertEquals("SID=aaa; SAPISID=99999/XyZ", DesktopCookieExtractor.extract(curlH))
    }

    @Test
    fun `extracts cookie from Windows cmd cURL with caret escaping`() {
        val curlCmd = """
            curl ^"https://music.youtube.com/youtubei/v1/browse^" ^
              -H ^"accept: */*^" ^
              -b ^"SID=aaa; SAPISID=123^&45/AbC; __Secure-3PAPISID=tok^%3D^" ^
              -H ^"origin: https://music.youtube.com^"
        """.trimIndent()
        val extracted = DesktopCookieExtractor.extract(curlCmd)
        assertEquals("SID=aaa; SAPISID=123&45/AbC; __Secure-3PAPISID=tok%3D", extracted)
        assertTrue(DesktopBrowserCookies.hasSigningSecret(extracted))
    }

    @Test
    fun `extracts cookies from PowerShell Invoke-WebRequest copy`() {
        val ps = """
            ${'$'}session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
            ${'$'}session.Cookies.Add((New-Object System.Net.Cookie("SID", "aaa", "/", ".youtube.com")))
            ${'$'}session.Cookies.Add((New-Object System.Net.Cookie("SAPISID", "bbb/ccc", "/", ".youtube.com")))
            ${'$'}session.Cookies.Add((New-Object System.Net.Cookie("__Secure-3PAPISID", "ddd", "/", ".youtube.com")))
            Invoke-WebRequest -UseBasicParsing -Uri "https://music.youtube.com/youtubei/v1/browse" -WebSession ${'$'}session
        """.trimIndent()
        val extracted = DesktopCookieExtractor.extract(ps)
        assertEquals("SID=aaa; SAPISID=bbb/ccc; __Secure-3PAPISID=ddd", extracted)
        assertTrue(DesktopBrowserCookies.hasSigningSecret(extracted))
    }

    @Test
    fun `extracts cookie from fetch Nodejs copy`() {
        val fetchJs = """
            fetch("https://music.youtube.com/youtubei/v1/browse", {
              "headers": {
                "accept": "*/*",
                "cookie": "SID=aaa; SAPISID=fetch_secret; YSC=zzz",
                "x-origin": "https://music.youtube.com"
              },
              "method": "POST"
            });
        """.trimIndent()
        assertEquals("SID=aaa; SAPISID=fetch_secret; YSC=zzz", DesktopCookieExtractor.extract(fetchJs))
    }

    @Test
    fun `extracts cookie from raw multiline HTTP headers`() {
        val headers = """
            POST /youtubei/v1/browse HTTP/2
            Host: music.youtube.com
            User-Agent: Mozilla/5.0
            Cookie: SID=aaa; SAPISID=header_secret
            Origin: https://music.youtube.com
        """.trimIndent()
        assertEquals("SID=aaa; SAPISID=header_secret", DesktopCookieExtractor.extract(headers))
    }

    @Test
    fun `handles blank input`() {
        assertEquals("", DesktopCookieExtractor.extract("   \n\t  "))
    }

    @Test
    fun `strips stray line breaks a wrapped paste leaves inside the cookie`() {
        val wrapped = "SID=aaa; SAPISID=12345/\r\nAbCdEf; HSID=x\nyz"
        val cookie = DesktopCookieExtractor.extract(wrapped)
        assertEquals("SID=aaa; SAPISID=12345/AbCdEf; HSID=xyz", cookie)
        assertTrue('\r' !in cookie && '\n' !in cookie)
    }
}
