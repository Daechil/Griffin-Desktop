package com.music.bitchord.desktop

/**
 * Extracts a clean HTTP `Cookie` header value from whatever the user copied out of their own
 * browser DevTools: a raw Cookie header, `Copy as cURL (bash / cmd)`, `Copy as PowerShell`,
 * `Copy as fetch (Node.js)`, or raw HTTP request headers.
 */
internal object DesktopCookieExtractor {

    /**
     * Normalises [raw] into a `name=value; ...` cookie string. If no wrapper format is recognised,
     * returns the trimmed input (with any leading `Cookie:` prefix removed).
     */
    // A stray line break would make OkHttp refuse the whole Cookie header.
    fun extract(raw: String): String = extractUnsanitized(raw).replace(LINE_BREAKS, "")

    private fun extractUnsanitized(raw: String): String {
        val text = raw.trim()
        if (text.isEmpty()) return ""

        extractFromPowerShellCookies(text)?.let { return it }
        extractFromCurlCmd(text)?.let { return it }
        extractFromCurlBash(text)?.let { return it }
        extractFromFetchOrHeaderMap(text)?.let { return it }
        extractFromHeaderLines(text)?.let { return it }

        return stripCookiePrefix(text).trim().trim('"', '\'')
    }

    private fun extractFromPowerShellCookies(text: String): String? {
        val matches = PS_COOKIE_ADD.findAll(text).toList()
        if (matches.isEmpty()) return null
        val cookies = LinkedHashMap<String, String>()
        for (match in matches) {
            val name = match.groupValues[1].trim()
            val value = unescapePowerShell(match.groupValues[2].trim())
            if (name.isNotEmpty() && value.isNotEmpty()) {
                cookies[name] = value
            }
        }
        return cookies.entries
            .joinToString("; ") { "${it.key}=${it.value}" }
            .takeIf { it.isNotBlank() }
    }

    private fun extractFromCurlCmd(text: String): String? {
        CURL_CMD_FLAG_B.find(text)?.let { match ->
            return unescapeCmd(match.groupValues[2]).trim()
        }
        CURL_CMD_HEADER.find(text)?.let { match ->
            return unescapeCmd(match.groupValues[1]).trim()
        }
        return null
    }

    private fun extractFromCurlBash(text: String): String? {
        CURL_BASH_FLAG_B_SINGLE.find(text)?.let { match ->
            return match.groupValues[2].replace("'\\''", "'").trim()
        }
        CURL_BASH_FLAG_B_DOUBLE.find(text)?.let { match ->
            return match.groupValues[2].replace("\\\"", "\"").trim()
        }
        CURL_BASH_HEADER_SINGLE.find(text)?.let { match ->
            return match.groupValues[1].replace("'\\''", "'").trim()
        }
        CURL_BASH_HEADER_DOUBLE.find(text)?.let { match ->
            return match.groupValues[1].replace("\\\"", "\"").trim()
        }
        return null
    }

    private fun extractFromFetchOrHeaderMap(text: String): String? {
        FETCH_OR_PS_HEADER_DOUBLE.find(text)?.let { match ->
            return match.groupValues[1].replace("\\\"", "\"").trim()
        }
        FETCH_OR_PS_HEADER_SINGLE.find(text)?.let { match ->
            return match.groupValues[1].replace("\\'", "'").trim()
        }
        return null
    }

    private fun extractFromHeaderLines(text: String): String? {
        if ('\n' !in text && '\r' !in text) return null
        for (line in text.lineSequence()) {
            val trimmed = line.trim()
            if (trimmed.startsWith("cookie:", ignoreCase = true)) {
                val value = trimmed.substringAfter(':').trim()
                if (value.isNotEmpty()) return value
            }
        }
        return null
    }

    private fun stripCookiePrefix(text: String): String =
        if (text.startsWith("cookie:", ignoreCase = true)) {
            text.substringAfter(':').trim()
        } else {
            text
        }

    private fun unescapeCmd(value: String): String {
        val sb = StringBuilder(value.length)
        var i = 0
        while (i < value.length) {
            if (value[i] == '^' && i + 1 < value.length) {
                sb.append(value[i + 1])
                i += 2
            } else {
                sb.append(value[i])
                i++
            }
        }
        return sb.toString()
    }

    private fun unescapePowerShell(value: String): String =
        value.replace("`\"", "\"").replace("``", "`")

    private val LINE_BREAKS = Regex("[\\r\\n]+")

    private val PS_COOKIE_ADD = Regex(
        """System\.Net\.Cookie\(\s*"([^"]+)"\s*,\s*"((?:[^"`]|`.)*)"\s*[,)]""",
    )

    private val CURL_CMD_FLAG_B = Regex(
        """(?i)(?:^|\s)(-b|--cookie)\s+\^"((?:[^\r\n]|\r?\n)*?)\^"(?:\s|$)""",
    )

    private val CURL_CMD_HEADER = Regex(
        """(?i)(?:^|\s)(?:-H|--header)\s+\^"cookie\s*:\s*((?:[^\r\n])*?)\^"(?:\s|$)""",
    )

    private val CURL_BASH_FLAG_B_SINGLE = Regex(
        """(?i)(?:^|\s)(-b|--cookie)\s+'((?:[^']|'\\'')*)'""",
    )

    private val CURL_BASH_FLAG_B_DOUBLE = Regex(
        """(?i)(?:^|\s)(-b|--cookie)\s+"((?:[^"\\]|\\.)*)"""",
    )

    private val CURL_BASH_HEADER_SINGLE = Regex(
        """(?i)(?:^|\s)(?:-H|--header)\s+'cookie\s*:\s*((?:[^']|'\\'')*)'""",
    )

    private val CURL_BASH_HEADER_DOUBLE = Regex(
        """(?i)(?:^|\s)(?:-H|--header)\s+"cookie\s*:\s*((?:[^"\\]|\\.)*)"""",
    )

    private val FETCH_OR_PS_HEADER_DOUBLE = Regex(
        """(?i)["']cookie["']\s*[:=]\s*"((?:[^"\\]|\\.)+)"""",
    )

    private val FETCH_OR_PS_HEADER_SINGLE = Regex(
        """(?i)["']cookie["']\s*[:=]\s*'((?:[^'\\]|\\.)+)'""",
    )
}
