# Griffin Desktop — Agent Instructions

## Overview & Tech Stack
- Windows desktop app of **Griffin** (unofficial Korean fork of BitChord upstream 1.10.1), built with Kotlin, Compose Multiplatform Desktop 1.10.3, JDK 21, JavaFX WebView, JavaCPP/FFmpeg, ONNX Runtime, and C++ JNI native bridges.
- Carries `Daechil/Griffin` (`ko-1.10.1`) history on `main` so shared code merges cleanly. Only `:desktopApp` and `:desktopUi` are built/released here; Android is built only from `Daechil/Griffin`.

## Project Layout
- `desktopApp/`: Desktop host, Windows integration, settings, localization (`src/main/resources/strings/desktop-{en,ko,...}.xml`), and native C++ modules (`native/window`, `native/analysis`, `native/smtc`).
- `desktopUi/`: Desktop Compose player/browse UI (resource package `com.music.bitchord.sharedui.resources.*`).
- `shared/`: Shared KMP core (lossless core lives in `shared/.../sources/lossless`).
- `tools/`: `ko_desktop_strings.py` (syncs shared Korean strings from Android XML).
- `.github/workflows/`: `windows-test.yml` (CI installer artifact), `windows-release.yml` (manual release).
- `CHANGELOG.md` (SemVer release notes), `DESKTOP_PLAN.md` (desktop roadmap & status).

## Commands
- **Unit tests (Windows)**: `.\gradlew.bat :shared:jvmTest :desktopUi:jvmTest :desktopApp:test --offline` (POSIX: `./gradlew ... --offline`)
- **Run desktop app**: `.\gradlew.bat :desktopApp:run --offline`
- **Sync KO strings**: `python3 tools/ko_desktop_strings.py`
- **Merge Android updates**: `git fetch griffin ko-1.10.1` then `git merge griffin/ko-1.10.1` (remote `griffin` = `Daechil/Griffin`)

## Talking with the Owner & Releases
- Reply in Korean, 해요체. Plans are welcome before larger work.
- **Never push `main` or trigger a release without an explicit `"빌드해"`.**
- Pushing `main` or `claude/**` (outside `**.md`) runs `windows-test.yml`, producing installer workflow artifacts and verifying `bitchord_analysis.dll`/`bitchord_smtc.dll`/`bitchord_window.dll` + ONNX models (never publishes a release).
- Releases publish ONLY via manual `workflow_dispatch` on `.github/workflows/windows-release.yml` (`channel`: `beta` or `stable`, SemVer tag from `CHANGELOG.md` `## v2.X.Y[-beta.N] · date`).

## Conventions & Pitfalls
- **Merging `griffin/ko-1.10.1`**: Keep deleted Android workflows deleted. Lossless core sits in `shared/.../sources/lossless` (resolve conflicts toward `shared`). When `sharedUi` changes, port carefully into `desktopUi` preserving desktop hooks (`showBar`, `if (!quiet)` in `PlayerLyrics`, desktop hover/overlays, `com.music.bitchord.sharedui.resources.*`), then run `python3 tools/ko_desktop_strings.py`.
- **Strings**: UI strings use `DesktopStrings["key", "English"]`. **Never add new keys to `desktop-en.xml`** unless translated across all 15 `desktop-*.xml` files (`DesktopStringsTest` enforces 15-locale parity); add desktop-only Korean strings to `desktop-ko.xml` in 해요체 with English fallback at call sites. Android `strings_ko.xml` additions still follow `Griffin`'s rules (`ko_strings.py`).
- **Secrets**: Claude API key and lossless sessions are sealed on Windows via DPAPI (`DesktopWindowsCrypto`) and never shown back or logged.

## Verification, Safety & Workflow
- **Verification**: `:shared:jvmTest :desktopUi:jvmTest :desktopApp:test --offline` must pass with 0 failures (`DesktopStringsTest` included).
- **Safety**: Never log or print API keys, cookies, tokens, or lyrics; keep keys out of exports/backups; put nothing private in CI inputs; never ask for secrets in chat.
- **Efficiency**: Read only needed line ranges, batch commands, and wait on CI with one background command rather than repeated polling.
