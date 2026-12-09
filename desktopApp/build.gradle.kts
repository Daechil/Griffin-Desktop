import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.TimeUnit
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream
import org.jetbrains.compose.desktop.application.dsl.TargetFormat
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

/** Latest release version parsed from CHANGELOG.md so local runs mirror the current release. */
val changelogVersion: String? = rootProject.file("CHANGELOG.md")
    .takeIf { it.isFile }
    ?.useLines { lines ->
        lines.mapNotNull { line ->
            Regex("""^##\s+v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)""")
                .find(line.trim())
                ?.groupValues
                ?.get(1)
        }.firstOrNull()
    }

/** What the packages, the launcher and the settings footer all say. */
val appVersion: String = providers.gradleProperty("bitchord.version").orNull
    ?.removePrefix("v")
    ?.takeIf { it.isNotBlank() }
    ?: changelogVersion
    ?: "2.2.0"

/** Which platform this build is *for*, which is the host unless told otherwise. */
val hostIsWindows = System.getProperty("os.name").contains("Windows", ignoreCase = true)
val hostIsLinux = System.getProperty("os.name").contains("Linux", ignoreCase = true)
val hostIsMac = System.getProperty("os.name").contains("Mac", ignoreCase = true)
val targetOs: String = (providers.gradleProperty("bitchord.target").orNull ?: when {
    hostIsWindows -> "windows"
    hostIsLinux -> "linux"
    hostIsMac -> "macos"
    else -> error("BitChord desktop supports Linux, Windows, and macOS only")
}).lowercase()

val hostArch = System.getProperty("os.arch").lowercase()
val isArm64 = hostArch == "aarch64" || hostArch == "arm64"

// Windows installer metadata requires MAJOR.MINOR.BUILD even though the app's public version is
// intentionally displayed without a patch number (1.7 rather than 1.7.0).
// The build number is the desktop version code; it also keeps "-beta1" out of the numeric installer version.
// KO: Griffin's CI passes its run number (-Pbitchord.desktopBuild) so each installer upgrades the
// last one; MSI caps this part at 65535.
val desktopVersionCode = providers.gradleProperty("bitchord.desktopBuild").orNull?.toIntOrNull()
    ?.takeIf { it in 1..65535 } ?: 29
val nativePackageVersion = appVersion.substringBefore('-').split('.').take(2).joinToString(".") + ".$desktopVersionCode"

// FFmpeg decodes audio; see DesktopAudioDecoder.
val javacppVersion = "1.5.12"
val ffmpegVersion = "7.1.1-$javacppVersion"
val nativeClassifier = when (targetOs) {
    "windows" -> "windows-x86_64"
    "linux" -> "linux-x86_64"
    "macos" -> if (isArm64) "macosx-arm64" else "macosx-x86_64"
    else -> error("BitChord desktop supports Linux, Windows, and macOS only")
}
private fun localProperty(name: String): String = rootProject.file("local.properties")
    .takeIf { it.isFile }
    ?.readLines()
    ?.firstOrNull { it.startsWith("$name=") }
    ?.substringAfter('=')
    ?.trim()
    ?.takeIf { it.isNotBlank() }
    ?: System.getenv(name).orEmpty().trim()

val desktopModuleIndexUrl = localProperty("MODULE_INDEX_URL")

// Last.fm signs every request with these, so signing in from inside the app
// needs them at hand. Supplied locally and never committed, as on Android.
val listenTogetherServer = localProperty("LISTEN_TOGETHER_SERVER").ifBlank { "https://griffin-music.party" }
val lastfmApiKey = localProperty("LASTFM_API_KEY")
val lastfmSecret = localProperty("LASTFM_SECRET")

plugins {
    id("org.jetbrains.kotlin.jvm")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("org.jetbrains.compose")
    id("org.jetbrains.kotlin.plugin.compose")
}

dependencies {
    // Already on the classpath through the NewPipe extractor.
    implementation("org.jsoup:jsoup:1.22.2")
    implementation("com.google.zxing:core:3.5.3")

    implementation(project(":shared"))
    // Its own copy of the player and pages; the phone and TV keep :sharedUi.
    implementation(project(":desktopUi"))
    // BotGuard & embedded login: Windows uses the listener's installed Chromium over CDP, while
    // macOS and Linux keep JavaFX WebView (WebKit). Per-platform jars carry the natives.
    if (targetOs != "windows") {
        val javafxClassifier = when (targetOs) {
            "macos" -> if (isArm64) "mac-aarch64" else "mac"
            else -> "linux"
        }
        listOf("base", "graphics", "controls", "media", "web").forEach { module ->
            implementation("org.openjfx:javafx-$module:21.0.10:$javafxClassifier")
        }
    }

    // The shared player loads artwork through Coil, as the phone does.
    implementation("io.coil-kt.coil3:coil-network-okhttp:3.0.4")

    // Automix runs the same two models the Android build does.
    implementation("com.microsoft.onnxruntime:onnxruntime:1.29.0")

    // Decoding, resampling and demuxing for the audio engine.
    implementation("org.bytedeco:javacpp:$javacppVersion")
    implementation("org.bytedeco:javacpp:$javacppVersion:$nativeClassifier")
    implementation("org.bytedeco:ffmpeg:$ffmpegVersion")
    implementation("org.bytedeco:ffmpeg:$ffmpegVersion:$nativeClassifier")

    // The same backdrop blur the Android build uses for its floating bars.
    // On Windows, 1.7.2 keeps this Compose Desktop 1.10.3 app on the matching UI/text/animation
    // runtime. Preserve Linux's existing dependency graph exactly as it was.
    val desktopHazeVersion = if (targetOs == "windows") "1.7.2" else "1.7.3"
    implementation("dev.chrisbanes.haze:haze:$desktopHazeVersion")
    implementation("dev.chrisbanes.haze:haze-materials:$desktopHazeVersion")

    implementation(compose.runtime)
    implementation(compose.foundation)
    implementation(compose.material3)
    implementation(compose.components.resources)
    // Only the 67 icons used in Griffin-Desktop are vendored in :desktopUi on top of material-icons-core.
    // The Skiko runtime rides in on this, and Skiko is per-platform.
    implementation(
        when (targetOs) {
            "windows" -> compose.desktop.windows_x64
            "macos" -> if (isArm64) compose.desktop.macos_arm64 else compose.desktop.macos_x64
            else -> compose.desktop.linux_x64
        }
    )

    implementation("io.ktor:ktor-client-core:3.5.2")
    // DesktopHttp shares :shared's OkHttp engine instead of bundling a second CIO selector/thread pool.
    implementation("io.ktor:ktor-client-content-negotiation:3.5.2")
    // Listen Together speaks over a WebSocket; the Discord gateway already uses the same engine.
    implementation("io.ktor:ktor-client-websockets:3.5.2")
    implementation("io.ktor:ktor-serialization-kotlinx-json:3.5.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-swing:1.9.0")
    implementation("org.slf4j:slf4j-nop:2.0.16")

    // Browsers keep their cookies in SQLite, and importing a session from one is how this app signs
    // in — see DesktopBrowserCookies.
    implementation("org.xerial:sqlite-jdbc:3.47.1.0")
    // Chromium protects its Windows master key with DPAPI. JNA's platform helpers let the app
    // unwrap that key in the same Windows user session without invoking a shell or exposing it.
    implementation("net.java.dev.jna:jna-platform:5.19.1")

    // Linux desktop media controls use the standard session-bus MPRIS interfaces.
    if (targetOs == "linux") {
        implementation("com.github.hypfvieh:dbus-java-core:5.2.0")
        implementation("com.github.hypfvieh:dbus-java-transport-junixsocket:5.2.0")
    }

    // Same URL deobfuscation helper used by Android's StreamResolver.
    implementation("com.github.TeamNewPipe:NewPipeExtractor:v0.26.3")

    // QuickJS sandbox for Android-compatible source modules (already brought in by innertubex).
    implementation("io.github.dokar3:quickjs-kt:1.0.14")

    testImplementation(kotlin("test"))
}

tasks.withType<Test> {
    systemProperty("java.awt.headless", "true")
    // Keep unit tests deterministic regardless of the host OS locale (e.g. Korean Windows).
    systemProperty("user.language", "en")
    systemProperty("user.country", "US")
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_21)
    }
    sourceSets.named("main") {
        kotlin.srcDir(if (targetOs == "windows") "src/windows/kotlin" else "src/nonWindows/kotlin")
        if (targetOs == "linux") {
            kotlin.srcDir("src/linux/kotlin")
        } else {
            kotlin.srcDir("src/nonLinux/kotlin")
        }
    }
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(21))
    }
    sourceSets.named("main") {
        if (targetOs == "linux") {
            java.srcDir("src/linux/java")
        }
    }
}

/** Builds the Automix analyser from the same C++ the Android app compiles. */
// Per target, because both write the library under the same name and a Windows cross-build
// otherwise left a `.dll` where the next Linux run looked for its `.so`.
val analysisNativeDir = layout.buildDirectory.dir("native/$targetOs")

/** The tiny Windows frame bridge is independent of the optional analyser and SMTC libraries. */
val windowNativeDir = layout.buildDirectory.dir("native-window/$targetOs")

/**
 * Whether this build is producing the analyser for a platform that is not the one running the
 * build.
 */
val crossBuildingForWindows = targetOs == "windows" && !hostIsWindows

/**
 * An executable's absolute path, from the PATH this build was invoked with.
 *
 * Resolved here rather than left to the child process. Gradle runs external
 * commands from the daemon, whose own PATH is whatever it was started with, so
 * a daemon reused from a shell that had no cmake cannot find the one the
 * current shell does — it fails with a bare "No such file or directory" while
 * `cmake --version` works fine in the terminal beside it.
 */
/**
 * Whether a tool on the PATH can actually be started.
 *
 * A PATH entry can be a wrapper script whose own interpreter is gone; it is a file, it is
 * executable, and it fails only at exec time — which surfaces as a build failure rather than as the
 * missing-tool path this build already handles.
 */
fun runs(tool: File): Boolean = runCatching {
    val process = ProcessBuilder(tool.absolutePath, "--version")
        .redirectOutput(ProcessBuilder.Redirect.DISCARD)
        .redirectError(ProcessBuilder.Redirect.DISCARD)
        .start()
    if (!process.waitFor(10, TimeUnit.SECONDS)) {
        process.destroyForcibly()
        false
    } else {
        process.exitValue() == 0
    }
}.getOrDefault(false)

fun findOnPath(tool: String): File? {
    // Windows keeps the extension on the file and off the command line, so a bare name matches
    // nothing on disk: PATHEXT is the list a shell would have tried.
    val names = if (!hostIsWindows) {
        listOf(tool)
    } else {
        val extensions = System.getenv("PATHEXT").orEmpty()
            .ifBlank { ".COM;.EXE;.BAT;.CMD" }
            .split(';')
            .filter(String::isNotBlank)
        listOf(tool) + extensions.map { tool + it.lowercase() }
    }
    return System.getenv("PATH").orEmpty()
        .split(File.pathSeparator)
        .filter(String::isNotBlank)
        .flatMap { directory -> names.map { File(directory, it) } }
        // A PATHEXT match is executable by definition, and Windows' own canExecute is unreliable.
        .firstOrNull { it.isFile && (hostIsWindows || it.canExecute()) && runs(it) }
}

fun cmakeBinary(): String = findOnPath("cmake")?.absolutePath ?: "cmake"

val buildAnalysisNative by tasks.registering {
    val cmakeSource = project.file("native")
    val outputDir = analysisNativeDir.get().asFile
    val crossing = crossBuildingForWindows
    val toolchain = project.file("native/mingw-w64.cmake")
    inputs.dir(rootProject.file("native/analyzer"))
    inputs.dir(rootProject.file("app/src/main/cpp/jni"))
    inputs.dir(project.file("native"))
    inputs.property("target", targetOs)
    outputs.dir(outputDir)
    onlyIf {
        val cmake = findOnPath("cmake")
        if (cmake == null) {
            logger.lifecycle(
                "no usable cmake — building without the Automix analyser. If cmake is installed, " +
                    "a Gradle daemon started before it was on PATH may be in use: ./gradlew --stop",
            )
        }
        val compilerName = if (crossing) "x86_64-w64-mingw32-g++" else "g++"
        val compiler = targetOs != "windows" || findOnPath(compilerName) != null
        val ninja = targetOs != "windows" || findOnPath("ninja") != null
        if (cmake != null && (!compiler || !ninja)) {
            logger.lifecycle(
                "$compilerName or Ninja not found — the Windows build will have no Automix analyser. " +
                    "Install a MinGW C++ compiler and Ninja, then rebuild.",
            )
        }
        cmake != null && compiler && ninja
    }
    doLast {
        val javaHome = System.getProperty("java.home")
        val compiler = if (targetOs == "windows") {
            findOnPath(if (crossing) "x86_64-w64-mingw32-g++" else "g++")
                ?: error("the Windows C++ compiler disappeared while building the analyser")
        } else {
            null
        }
        val ninja = if (targetOs == "windows") {
            findOnPath("ninja") ?: error("Ninja disappeared while building the analyser")
        } else {
            null
        }
        providers.exec {
            commandLine(
                buildList {
                    addAll(listOf(cmakeBinary(), "-S", cmakeSource.absolutePath, "-B", outputDir.absolutePath))
                    if (targetOs == "windows") {
                        // The host may not have Visual Studio/nmake. Select the MinGW toolchain we
                        // checked above and discard any generator cached by an earlier configure.
                        addAll(
                            listOf(
                                "--fresh",
                                "-G", "Ninja",
                                "-DCMAKE_MAKE_PROGRAM=${ninja!!.absolutePath}",
                                "-DCMAKE_CXX_COMPILER=${compiler!!.absolutePath}",
                            ),
                        )
                    }
                    add("-DCMAKE_BUILD_TYPE=Release")
                    if (crossing) add("-DCMAKE_TOOLCHAIN_FILE=${toolchain.absolutePath}")
                },
            )
            environment("JAVA_HOME", javaHome)
        }.result.get().assertNormalExitValue()
        providers.exec {
            commandLine(cmakeBinary(), "--build", outputDir.absolutePath, "--config", "Release", "-j", "4")
            environment("JAVA_HOME", javaHome)
        }.result.get().assertNormalExitValue()
    }
}

/**
 * Builds the Win32/DWM frame bridge even when the much larger analyser build is skipped during a
 * desktop UI run. It is intentionally absent from Linux builds, whose window manager remains the
 * sole owner of decoration and behaviour.
 */
val buildWindowNative by tasks.registering {
    val cmakeSource = project.file("native/window")
    val outputDir = windowNativeDir.get().asFile
    val crossing = crossBuildingForWindows
    val toolchain = project.file("native/mingw-w64.cmake")
    inputs.dir(cmakeSource)
    inputs.property("target", targetOs)
    outputs.dir(outputDir)
    onlyIf {
        if (targetOs != "windows") return@onlyIf false
        val cmake = findOnPath("cmake")
        val compiler = findOnPath(if (crossing) "x86_64-w64-mingw32-g++" else "g++")
        val ninja = findOnPath("ninja")
        if (cmake == null || compiler == null || ninja == null) {
            logger.lifecycle(
                "cmake, Ninja, or a MinGW C++ compiler is unavailable — the Windows build will " +
                    "fall back to Compose's frameless window behaviour.",
            )
        }
        cmake != null && compiler != null && ninja != null
    }
    doLast {
        val javaHome = System.getProperty("java.home")
        val compiler = findOnPath(if (crossing) "x86_64-w64-mingw32-g++" else "g++")
            ?: error("MinGW C++ compiler disappeared while building the Windows frame")
        val ninja = findOnPath("ninja")
            ?: error("Ninja disappeared while building the Windows frame")
        providers.exec {
            commandLine(
                buildList {
                    addAll(
                        listOf(
                            cmakeBinary(),
                            "-S", cmakeSource.absolutePath,
                            "-B", outputDir.absolutePath,
                            "-G", "Ninja",
                            "-DCMAKE_MAKE_PROGRAM=${ninja.absolutePath}",
                            "-DCMAKE_CXX_COMPILER=${compiler.absolutePath}",
                            "-DCMAKE_BUILD_TYPE=Release",
                        ),
                    )
                    if (crossing) add("-DCMAKE_TOOLCHAIN_FILE=${toolchain.absolutePath}")
                },
            )
            environment("JAVA_HOME", javaHome)
        }.result.get().assertNormalExitValue()
        providers.exec {
            commandLine(cmakeBinary(), "--build", outputDir.absolutePath, "-j", "4")
            environment("JAVA_HOME", javaHome)
        }.result.get().assertNormalExitValue()
    }
}

tasks.named<ProcessResources>("processResources") {
    dependsOn(buildAnalysisNative, buildWindowNative)
    from(analysisNativeDir) {
        include("*.so", "*.dll", "*.dylib")
        into("native")
    }
    from(windowNativeDir) {
        include("*.dll")
        into("native")
    }
}

// Kotlin 2.4 no longer contributes this JVM target's compiler output to Gradle's plain `jar`
// task in this project. Compose's dev runner and the portable launcher both use that jar, so add
// the output explicitly instead of producing a resources-only application archive.
tasks.named<Jar>("jar") {
    val kotlinClasses = tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileKotlin")
    dependsOn(kotlinClasses)
    from(kotlinClasses.flatMap { it.destinationDirectory })
}

/** Directory holding distribution JARs stripped to the current target OS/arch natives only. */
val strippedJarsDir = layout.buildDirectory.dir("stripped-jars/$targetOs")

fun isStrippedDistributionJar(fileName: String): Boolean =
    (fileName.startsWith("onnxruntime-") && fileName.endsWith(".jar")) ||
        (fileName.startsWith("sqlite-jdbc-") && fileName.endsWith(".jar")) ||
        (fileName.startsWith("quickjs-jvm") && fileName.endsWith(".jar")) ||
        (fileName.startsWith("jna-") && !fileName.startsWith("jna-platform-") && fileName.endsWith(".jar")) ||
        (fileName.startsWith("ffmpeg-") && fileName.endsWith("-$nativeClassifier.jar"))

val stripDistributionJars by tasks.registering {
    group = "distribution"
    description = "Strips foreign-OS native binaries, macOS .dSYM symbols, and unused FFmpeg video tools from distribution JARs."
    val runtime = configurations.named("runtimeClasspath")
    val outDirProvider = strippedJarsDir
    val osName = targetOs
    val arm64 = isArm64
    val classifier = nativeClassifier
    inputs.files(runtime)
    inputs.property("targetOs", osName)
    inputs.property("isArm64", arm64)
    inputs.property("nativeClassifier", classifier)
    outputs.dir(outDirProvider)
    doLast {
        val outDir = outDirProvider.get().asFile
        Files.createDirectories(outDir.toPath())

        val onnxKeepPrefix = when (osName) {
            "windows" -> "ai/onnxruntime/native/win-x64/"
            "linux" -> if (arm64) "ai/onnxruntime/native/linux-aarch64/" else "ai/onnxruntime/native/linux-x64/"
            "macos" -> if (arm64) "ai/onnxruntime/native/osx-aarch64/" else "ai/onnxruntime/native/osx-x64/"
            else -> error("Unsupported targetOs: $osName")
        }
        val sqliteKeepPrefix = when (osName) {
            "windows" -> "org/sqlite/native/Windows/x86_64/"
            "linux" -> if (arm64) "org/sqlite/native/Linux/aarch64/" else "org/sqlite/native/Linux/x86_64/"
            "macos" -> if (arm64) "org/sqlite/native/Mac/aarch64/" else "org/sqlite/native/Mac/x86_64/"
            else -> error("Unsupported targetOs: $osName")
        }
        val quickjsKeepPrefix = when (osName) {
            "windows" -> "jni/windows_x64/"
            "linux" -> if (arm64) "jni/linux_aarch64/" else "jni/linux_x64/"
            "macos" -> if (arm64) "jni/macos_aarch64/" else "jni/macos_x64/"
            else -> error("Unsupported targetOs: $osName")
        }
        val jnaKeepPrefix = when (osName) {
            "windows" -> "com/sun/jna/win32-x86-64/"
            "linux" -> if (arm64) "com/sun/jna/linux-aarch64/" else "com/sun/jna/linux-x86-64/"
            "macos" -> if (arm64) "com/sun/jna/darwin-aarch64/" else "com/sun/jna/darwin-x86-64/"
            else -> error("Unsupported targetOs: $osName")
        }
        val jnaJavaDirs = setOf("internal", "ptr", "win32")
        val ffmpegUnusedSegments = listOf("avfilter", "jniavfilter", "avdevice", "jniavdevice", "postproc", "jnipostproc")
        val ffmpegUnusedExecutables = setOf("ffmpeg", "ffmpeg.exe", "ffprobe", "ffprobe.exe")

        val producedNames = HashSet<String>()
        var totalBeforeBytes = 0L
        var totalAfterBytes = 0L

        runtime.get().files
            .filter { it.isFile && isStrippedDistributionJar(it.name) }
            .forEach { sourceJar ->
                val name = sourceJar.name
                producedNames.add(name)
                totalBeforeBytes += sourceJar.length()
                val targetJar = File(outDir, name)
                val tempJar = File(outDir, "$name.partial")

                var targetNativeCount = 0
                var hasAvcodec = false
                var hasAvformat = false

                ZipFile(sourceJar).use { zip ->
                    ZipOutputStream(tempJar.outputStream().buffered()).use { zos ->
                        val seen = HashSet<String>()
                        val entries = zip.entries()
                        while (entries.hasMoreElements()) {
                            val entry = entries.nextElement()
                            val entryName = entry.name
                            if (!seen.add(entryName)) continue

                            val keep = when {
                                name.startsWith("onnxruntime-") ->
                                    !entryName.startsWith("ai/onnxruntime/native/") ||
                                        (entryName.startsWith(onnxKeepPrefix) && !entryName.contains(".dSYM/"))
                                name.startsWith("sqlite-jdbc-") ->
                                    !entryName.startsWith("org/sqlite/native/") || entryName.startsWith(sqliteKeepPrefix)
                                name.startsWith("quickjs-jvm") ->
                                    !entryName.startsWith("jni/") || entryName.startsWith(quickjsKeepPrefix)
                                name.startsWith("jna-") && !name.startsWith("jna-platform-") -> {
                                    if (!entryName.startsWith("com/sun/jna/")) {
                                        true
                                    } else {
                                        val after = entryName.removePrefix("com/sun/jna/")
                                        !after.contains('/') ||
                                            after.substringBefore('/') in jnaJavaDirs ||
                                            entryName.startsWith(jnaKeepPrefix)
                                    }
                                }
                                name.startsWith("ffmpeg-") && name.endsWith("-$classifier.jar") -> {
                                    val leaf = entryName.substringAfterLast('/')
                                    ffmpegUnusedSegments.none { it in entryName } && leaf !in ffmpegUnusedExecutables
                                }
                                else -> true
                            }
                            if (!keep) continue

                            if (!entry.isDirectory) {
                                when {
                                    name.startsWith("onnxruntime-") && entryName.startsWith(onnxKeepPrefix) -> targetNativeCount++
                                    name.startsWith("sqlite-jdbc-") && entryName.startsWith(sqliteKeepPrefix) -> targetNativeCount++
                                    name.startsWith("quickjs-jvm") && entryName.startsWith(quickjsKeepPrefix) -> targetNativeCount++
                                    name.startsWith("jna-") && !name.startsWith("jna-platform-") && entryName.startsWith(jnaKeepPrefix) -> targetNativeCount++
                                    name.startsWith("ffmpeg-") && !entryName.startsWith("META-INF/") -> {
                                        if ("avcodec" in entryName) hasAvcodec = true
                                        if ("avformat" in entryName) hasAvformat = true
                                    }
                                }
                            }

                            val outEntry = ZipEntry(entryName).apply { time = entry.time }
                            zos.putNextEntry(outEntry)
                            if (!entry.isDirectory) {
                                zip.getInputStream(entry).use { it.copyTo(zos) }
                            }
                            zos.closeEntry()
                        }
                    }
                }

                when {
                    name.startsWith("onnxruntime-") -> check(targetNativeCount >= 1) {
                        "stripDistributionJars: no $onnxKeepPrefix binary kept in $name"
                    }
                    name.startsWith("sqlite-jdbc-") -> check(targetNativeCount >= 1) {
                        "stripDistributionJars: no $sqliteKeepPrefix binary kept in $name"
                    }
                    name.startsWith("quickjs-jvm") -> check(targetNativeCount >= 1) {
                        "stripDistributionJars: no $quickjsKeepPrefix binary kept in $name"
                    }
                    name.startsWith("jna-") && !name.startsWith("jna-platform-") -> check(targetNativeCount >= 1) {
                        "stripDistributionJars: no $jnaKeepPrefix binary kept in $name"
                    }
                    name.startsWith("ffmpeg-") -> check(hasAvcodec && hasAvformat) {
                        "stripDistributionJars: missing avcodec or avformat in stripped $name"
                    }
                }

                Files.move(tempJar.toPath(), targetJar.toPath(), StandardCopyOption.REPLACE_EXISTING)
                totalAfterBytes += targetJar.length()
            }

        outDir.listFiles().orEmpty()
            .filter { it.isFile && it.name !in producedNames }
            .forEach { it.delete() }

        logger.lifecycle(
            "stripDistributionJars ($osName): ${producedNames.size} jars stripped " +
                "${totalBeforeBytes / 1048576} MB -> ${totalAfterBytes / 1048576} MB " +
                "(saved ${(totalBeforeBytes - totalAfterBytes) / 1048576} MB)",
        )
    }
}

/** A Windows build that can be assembled here, since an installer cannot be. */
val windowsPortableDir = layout.buildDirectory.dir("windows-portable")

val windowsPortableAssemble by tasks.registering {
    group = "distribution"
    description = "Lays out a Windows-runnable folder: application jars, Windows natives, launcher."
    dependsOn(tasks.named("jar"), stripDistributionJars)
    val stage = windowsPortableDir.map { it.dir("BitChord") }
    val appJar = tasks.named<Jar>("jar").flatMap { it.archiveFile }
    val runtime = configurations.named("runtimeClasspath")
    val strippedOutDir = strippedJarsDir
    val version = appVersion
    val moduleIndex = desktopModuleIndexUrl
    val lastfmKey = lastfmApiKey
    val lastfmSharedSecret = lastfmSecret
    val mainClass = composeMainClass
    // Declared, not implied.
    inputs.file(appJar)
    inputs.files(runtime)
    inputs.dir(strippedOutDir)
    inputs.property("version", version)
    inputs.property("moduleIndex", moduleIndex)
    inputs.property("lastfm", lastfmKey.isNotBlank())
    inputs.property("mainClass", mainClass)
    outputs.dir(stage)
    doLast {
        val target = stage.get().asFile
        val lib = File(target, "lib")
        lib.deleteRecursively()
        lib.mkdirs()
        val strippedDirFile = strippedOutDir.get().asFile

        // Named by coordinate rather than by file name.
        runtime.get().incoming.artifacts.artifacts.forEach { artifact ->
            val id = artifact.id.componentIdentifier
            val group = (id as? org.gradle.api.artifacts.component.ModuleComponentIdentifier)?.group
            val name = if (group.isNullOrBlank()) artifact.file.name else "$group.${artifact.file.name}"
            val stripped = if (isStrippedDistributionJar(artifact.file.name)) File(strippedDirFile, artifact.file.name) else null
            val source = if (stripped != null && stripped.isFile) stripped else artifact.file
            source.copyTo(File(lib, name), overwrite = true)
        }
        appJar.get().asFile.copyTo(File(lib, "bitchord-app.jar"), overwrite = true)

        // `lib\*` rather than a spelled-out classpath: the wildcard is what keeps this working when
        // a dependency is added, and the JVM is what expands it.
        File(target, "BitChord.bat").writeText(
            buildString {
                appendLine("@echo off")
                appendLine("setlocal")
                appendLine("rem BitChord, portable. Needs a Java 21+ runtime on PATH or in JAVA_HOME.")
                appendLine("set \"HERE=%~dp0\"")
                appendLine("set \"RUNNER=java\"")
                appendLine("if defined JAVA_HOME set \"RUNNER=%JAVA_HOME%\\bin\\java\"")
                append("\"%RUNNER%\" -Dbitchord.version=$version")
                if (moduleIndex.isNotBlank()) append(" -Dbitchord.module.index=$moduleIndex")
                if (lastfmKey.isNotBlank() && lastfmSharedSecret.isNotBlank()) {
                    append(" -Dbitchord.lastfm.key=$lastfmKey -Dbitchord.lastfm.secret=$lastfmSharedSecret")
                }
                appendLine(" -cp \"%HERE%lib\\*\" $mainClass %*")
                appendLine("endlocal")
            },
        )

        // What "it builds" is not the same as "it runs", and the difference is exactly what shipped
        // a broken archive.
        val jars = lib.listFiles { file: File -> file.name.endsWith(".jar") }.orEmpty()
        fun holds(entry: String) = jars.any { jar ->
            ZipFile(jar).use { zip -> zip.getEntry(entry) != null }
        }
        val problems = buildList {
            if (!holds("com/music/bitchord/desktop/MainKt.class")) {
                add("the BitChord desktop entry point is missing")
            }
            if (!holds("androidx/compose/runtime/Composer.class")) {
                add("the Compose runtime is missing")
            }
            if (jars.none { it.name.contains("skiko-awt-runtime-windows") }) {
                add("the Windows Skiko renderer is missing")
            }
            if (jars.any { it.name.contains("skiko-awt-runtime-linux") }) {
                add("a Linux Skiko renderer is in a Windows archive")
            }
            if (!holds("org/bytedeco/ffmpeg/windows-x86_64/avformat.dll") &&
                jars.none { it.name.contains("ffmpeg") && it.name.contains("windows-x86_64") }
            ) {
                add("the Windows FFmpeg natives are missing")
            }
        }
        check(problems.isEmpty()) { "windowsPortable: " + problems.joinToString("; ") }

        val analyser = File(analysisNativeDir.get().asFile, "bitchord_analysis.dll").isFile
        logger.lifecycle(
            if (analyser) {
                "windowsPortable: verified — Compose runtime, Windows renderer, Windows FFmpeg, Automix analyser."
            } else {
                "windowsPortable: verified, but no bitchord_analysis.dll — Automix will not run in this archive. " +
                    "Rebuild with: nix-shell -p cmake pkgsCross.mingwW64.buildPackages.gcc"
            },
        )
    }
}

val windowsPortable by tasks.registering(Zip::class) {
    group = "distribution"
    description = "Zips the portable Windows folder for copying to a Windows machine."
    dependsOn(windowsPortableAssemble)
    from(windowsPortableDir)
    archiveFileName.set("BitChord-$appVersion-windows-portable.zip")
    destinationDirectory.set(layout.buildDirectory.dir("distributions"))
    doLast { logger.lifecycle("windowsPortable: ${archiveFile.get().asFile.absolutePath}") }
}

val composeMainClass = "com.music.bitchord.desktop.MainKt"

compose.desktop {
    application {
        javaHome = javaToolchains.launcherFor(java.toolchain).map {
            it.metadata.installationPath.asFile.absolutePath
        }.get()
        mainClass = composeMainClass
        jvmArgs("-Xmx512m")
        jvmArgs("-XX:+UseG1GC", "-XX:G1PeriodicGCInterval=20000", "-XX:G1PeriodicGCSystemLoadThreshold=0")
        jvmArgs("-Dbitchord.version=$appVersion")
        if (desktopModuleIndexUrl.isNotBlank()) {
            jvmArgs("-Dbitchord.module.index=$desktopModuleIndexUrl")
        }
        if (lastfmApiKey.isNotBlank() && lastfmSecret.isNotBlank()) {
            jvmArgs("-Dbitchord.lastfm.key=$lastfmApiKey", "-Dbitchord.lastfm.secret=$lastfmSecret")
        }
        if (listenTogetherServer.isNotBlank()) {
            jvmArgs("-Dbitchord.listentogether.server=$listenTogetherServer")
        }

        buildTypes.release.proguard {
            isEnabled.set(false)
            obfuscate.set(false)
            optimize.set(false)
            configurationFiles.from(project.file("packaging/proguard-rules.pro"))
        }

        nativeDistributions {
            targetFormats(
                TargetFormat.Dmg,
                TargetFormat.Pkg,
                TargetFormat.Exe,
                TargetFormat.Msi,
                TargetFormat.Deb,
                TargetFormat.Rpm,
            )
            // KO: its own name and upgrade id, so it installs beside (never over) BitChord.
            packageName = "Griffin"
            packageVersion = nativePackageVersion
            description = if (targetOs == "windows") "Griffin" else "Griffin, an unofficial Korean BitChord"
            vendor = "Griffin (unofficial BitChord fork)"
            copyright = "Copyright © 2026 BitChord contributors"

            val baseModules = mutableListOf(
                "java.base",
                "java.desktop",
                "java.logging",
                "java.net.http",
                "java.prefs",
                "java.sql",
                "java.xml",
                "jdk.crypto.ec",
                "jdk.dynalink",
                // KO: Tidal/Qobuz verification serves its one-shot page from
                // com.sun.net.httpserver.HttpServer, which lives here (DesktopLossless.verify).
                "jdk.httpserver",
                "jdk.localedata",
                "jdk.unsupported",
                "jdk.zipfs",
            )
            if (targetOs != "windows") {
                // JavaFX WebEngine on Linux/macOS requires JSObject and HTMLDocument.
                baseModules += listOf("jdk.jsobject", "jdk.xml.dom")
            }
            modules(*baseModules.toTypedArray())

            macOS {
                iconFile.set(project.file("packaging/icons/AppIcon.icns"))
                bundleID = "com.music.bitchord"
                appCategory = "public.app-category.music"
                dockName = "Griffin"
                infoPlist {
                    extraKeysRawXml = """
                        <key>NSRequiresAquaSystemAppearance</key>
                        <false/>
                    """.trimIndent()
                }
            }

            linux {
                iconFile.set(project.file("packaging/icons/AppIcon.png"))
                menuGroup = "Audio"
                appCategory = "AudioVideo;Audio;Player"
                debMaintainer = "85984486+AbhiTheModder@users.noreply.github.com"
                rpmLicenseType = "GPL-3.0"
            }

            windows {
                iconFile.set(project.file("packaging/icons/AppIcon.ico"))
                upgradeUuid = "ad1992be-6e7e-40a5-9896-61f3ebc62b19"
                menuGroup = "Griffin"
                shortcut = true
                dirChooser = false
                perUserInstall = true
            }
        }
    }

}

gradle.projectsEvaluated {
    tasks.withType(org.jetbrains.compose.desktop.application.tasks.AbstractJLinkTask::class.java).configureEach {
        runCatching {
            val prop = javaClass.getMethod("getCompressionLevel\$compose").invoke(this)
                as org.gradle.api.provider.Property<Any>
            val enumClass = Class.forName(
                "org.jetbrains.compose.desktop.application.internal.RuntimeCompressionLevel",
                true,
                javaClass.classLoader,
            )
            val zip = enumClass.getField("ZIP").get(null)
            prop.set(zip)
        }.onFailure {
            logger.warn("Could not set jlink ZIP compression: ${it.message}")
        }
    }
    tasks.withType(org.jetbrains.compose.desktop.application.tasks.AbstractJPackageTask::class.java).configureEach {
        dependsOn(stripDistributionJars)
        val originalFiles = project.files(files.from.toList())
        val strippedOut = strippedJarsDir
        files.setFrom(
            providers.provider {
                val outDir = strippedOut.get().asFile
                originalFiles.files.map { file ->
                    val replacement = if (isStrippedDistributionJar(file.name)) File(outDir, file.name) else null
                    if (replacement != null && replacement.isFile) replacement else file
                }
            },
        )
        files.builtBy(originalFiles)
    }
}
