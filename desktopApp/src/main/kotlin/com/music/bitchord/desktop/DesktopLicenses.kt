package com.music.bitchord.desktop

/** What this build is made of, and on what terms. */
internal data class DesktopLicense(
    val name: String,
    val license: String,
    val url: String,
    val note: String = "",
)

/** Grouped the way someone checking a licence actually reads. */
internal data class DesktopLicenseGroup(
    val title: String,
    val entries: List<DesktopLicense>,
)

internal object DesktopLicenses {

    val groups: List<DesktopLicenseGroup> = listOf(
        DesktopLicenseGroup(
            "This application",
            listOf(
                DesktopLicense(
                    "BitChord",
                    "GPL-3.0-or-later",
                    "https://www.gnu.org/licenses/gpl-3.0.html",
                    "Your music, your way.",
                ),
            ),
        ),
        DesktopLicenseGroup(
            "Audio",
            buildList {
                add(
                    DesktopLicense(
                        "FFmpeg",
                        "LGPL-2.1-or-later",
                        "https://ffmpeg.org",
                        "Decoding, demuxing and resampling. The LGPL build is used " +
                            "deliberately; the GPL-enabled variant is not shipped.",
                    ),
                )
                add(
                    DesktopLicense(
                        "JavaCPP / JavaCPP Presets",
                        "Apache-2.0",
                        "https://github.com/bytedeco/javacpp",
                        "The bridge from the JVM to FFmpeg.",
                    ),
                )
                if (!DesktopPlatform.isWindows) {
                    add(
                        DesktopLicense(
                            "OpenJFX",
                            "GPL-2.0-with-classpath-exception",
                            "https://openjfx.io",
                            "WebKit runtime for BotGuard PoToken generation and fallback sign-in.",
                        ),
                    )
                }
            },
        ),
        DesktopLicenseGroup(
            "Application framework",
            listOf(
                DesktopLicense("Kotlin and kotlinx", "Apache-2.0", "https://kotlinlang.org"),
                DesktopLicense(
                    "Compose Multiplatform",
                    "Apache-2.0",
                    "https://www.jetbrains.com/lp/compose-multiplatform/",
                    "The user interface, shared with the Android application.",
                ),
                DesktopLicense("Ktor", "Apache-2.0", "https://ktor.io"),
                DesktopLicense(
                    "Haze",
                    "Apache-2.0",
                    "https://github.com/chrisbanes/haze",
                    "The backdrop blur behind the floating bars, as on Android.",
                ),
                DesktopLicense("SLF4J", "MIT", "https://www.slf4j.org"),
                DesktopLicense(
                    "Pretendard",
                    "OFL-1.1",
                    "https://github.com/orioncactus/pretendard",
                    "The bundled interface typeface; licence text in PRETENDARD_OFL_LICENSE.txt.",
                ),
            ),
        ),
        DesktopLicenseGroup(
            "Sources and integration",
            buildList {
                add(
                    DesktopLicense(
                        "NewPipeExtractor",
                        "GPL-3.0-or-later",
                        "https://github.com/TeamNewPipe/NewPipeExtractor",
                        "Stream URL deobfuscation, the same component the Android build uses.",
                    ),
                )
                add(
                    DesktopLicense(
                        "QuickJS (quickjs-kt)",
                        "MIT",
                        "https://github.com/dokar3/quickjs-kt",
                        "Runs source modules in a sandbox with no access to host classes.",
                    ),
                )
                if (DesktopPlatform.isLinux) {
                    add(
                        DesktopLicense(
                            "dbus-java",
                            "MIT",
                            "https://github.com/hypfvieh/dbus-java",
                            "MPRIS media controls and the system tray icon and menu.",
                        ),
                    )
                    add(
                        DesktopLicense(
                            "junixsocket",
                            "Apache-2.0",
                            "https://github.com/kohlschutter/junixsocket",
                            "Unix domain sockets for the session bus.",
                        ),
                    )
                }
            },
        ),
    )
}
