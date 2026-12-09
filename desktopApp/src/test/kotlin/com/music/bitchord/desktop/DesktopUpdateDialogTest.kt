package com.music.bitchord.desktop

import androidx.compose.ui.text.font.FontWeight
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DesktopUpdateDialogTest {

    @Test
    fun parseReleaseNoteLinesSkipsLeadingVersionHeaderAndClassifiesMarkdown() {
        val raw = """
            ## v2.1.1 · 2026-12-09

            > 무손실(FLAC) 재생 전환 안내를 추가했어요.

            ### [개선] 무손실(FLAC) 전환 안내
            - **설정 › 소스** 아래에 전환 안내를 표시해요.
            * `Opus → FLAC` 자동 교체 시 짧게 끊길 수 있어요.

            ---
            자세한 내용은 CHANGELOG를 확인해 주세요.
        """.trimIndent()

        val lines = parseReleaseNoteLines(raw)

        assertEquals(
            listOf(
                ReleaseNoteLine.Lead("무손실(FLAC) 재생 전환 안내를 추가했어요."),
                ReleaseNoteLine.Heading("[개선] 무손실(FLAC) 전환 안내"),
                ReleaseNoteLine.Bullet("**설정 › 소스** 아래에 전환 안내를 표시해요."),
                ReleaseNoteLine.Bullet("`Opus → FLAC` 자동 교체 시 짧게 끊길 수 있어요."),
                ReleaseNoteLine.Paragraph("자세한 내용은 CHANGELOG를 확인해 주세요."),
            ),
            lines,
        )
    }

    @Test
    fun parseReleaseNoteLinesReturnsEmptyForBlankInput() {
        assertEquals(emptyList(), parseReleaseNoteLines(""))
        assertEquals(emptyList(), parseReleaseNoteLines("   \n\t\n  "))
    }

    @Test
    fun parseReleaseNoteLinesTruncatesAtLineBoundaryWithEllipsis() {
        val lineA = "- First summary item line"
        val lineB = "- Second summary item line that goes well past the truncation limit"
        val raw = "$lineA\n$lineB"

        val lines = parseReleaseNoteLines(raw, maxChars = 42)

        assertEquals(
            listOf(
                ReleaseNoteLine.Bullet("First summary item line"),
                ReleaseNoteLine.Paragraph("…"),
            ),
            lines,
        )
    }

    @Test
    fun formatInlineMarkdownStripsMarkersAndAppliesSpanStyles() {
        val rendered = formatInlineMarkdown("**설정 › 소스**에서 `Opus → FLAC` 안내를 봐요")

        assertEquals("설정 › 소스에서 Opus → FLAC 안내를 봐요", rendered.text)
        assertEquals(2, rendered.spanStyles.size)

        val boldSpan = rendered.spanStyles[0]
        assertEquals("설정 › 소스", rendered.text.substring(boldSpan.start, boldSpan.end))
        assertEquals(FontWeight.SemiBold, boldSpan.item.fontWeight)

        val codeSpan = rendered.spanStyles[1]
        assertEquals("Opus → FLAC", rendered.text.substring(codeSpan.start, codeSpan.end))
        assertEquals(FontWeight.Medium, codeSpan.item.fontWeight)
    }

    @Test
    fun formatInlineMarkdownPreservesUnclosedMarkers() {
        val raw = "**unclosed bold and `unclosed code"
        val rendered = formatInlineMarkdown(raw)
        assertEquals(raw, rendered.text)
        assertTrue(rendered.spanStyles.isEmpty())
    }

    @Test
    fun updateStatusTextFormatsAllStates() {
        val current = DesktopUpdateChecker.currentVersion
        val info = DesktopUpdateChecker.UpdateInfo(
            version = "2.1.2",
            releaseUrl = "https://github.com/Daechil/Griffin-Desktop/releases/tag/v2.1.2",
            downloadUrl = "https://github.com/Daechil/Griffin-Desktop/releases/download/v2.1.2/app.msi",
            notes = null,
            isMsi = true,
        )

        val idle = updateStatusText(DesktopSelfUpdater.State.Idle)
        assertTrue(idle.contains(current))
        assertFalse(idle.contains("·"))

        val checking = updateStatusText(DesktopSelfUpdater.State.Checking)
        assertTrue(checking.contains(current))
        assertTrue(checking.contains("·"))

        val upToDate = updateStatusText(DesktopSelfUpdater.State.UpToDate(1234L))
        assertTrue(upToDate.contains(current))
        assertTrue(upToDate.contains("·"))

        val available = updateStatusText(DesktopSelfUpdater.State.Available(info))
        assertTrue(available.contains(current))
        assertTrue(available.contains("2.1.2"))

        val downloading = updateStatusText(
            DesktopSelfUpdater.State.Downloading(
                info = info,
                downloadedBytes = 450L,
                totalBytes = 1000L,
                fraction = 0.45f,
            ),
        )
        assertTrue(downloading.contains(current))
        assertTrue(downloading.contains("45%"))

        val ready = updateStatusText(
            DesktopSelfUpdater.State.Ready(
                info = info,
                file = Path.of("app.msi"),
                installMode = DesktopSelfUpdater.InstallMode.WINDOWS_MSI,
                autoApplyEligible = true,
            ),
        )
        assertTrue(ready.contains(current))
        assertTrue(ready.contains("2.1.2"))

        val applying = updateStatusText(DesktopSelfUpdater.State.Applying(info))
        assertTrue(applying.contains(current))
        assertTrue(applying.contains("·"))

        val failed = updateStatusText(DesktopSelfUpdater.State.Failed(info, "Network timeout"))
        assertTrue(failed.contains(current))
        assertTrue(failed.contains("Network timeout"))
    }
}
