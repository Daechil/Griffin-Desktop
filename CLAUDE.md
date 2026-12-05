# Griffin Desktop — working notes

The Windows app of **Griffin**, an unofficial Korean fork of BitChord (upstream 1.10.1).
This repository carries Griffin's whole tree and history (`Daechil/Griffin`, branch `ko-1.10.1`) so its
shared code merges straight in; only the desktop (`desktopApp`, `desktopUi`) is built here. The
Android app is built and released from `Daechil/Griffin`, never from here.

## Talking with the owner
- Reply in Korean, 해요체. Plans are welcome before larger work.
- Pushing `main` or a `claude/**` branch runs "Windows test build": an installer artifact only, never a release.
- **No release, tag or published installer until the owner decides** (version rule, code signing:
  DESKTOP_PLAN.md).
  Build #4 went up as the pre-release `v1.10.1-desktop.4` on the owner's ask (2026-12-05); each further
  release, pre-release or not, still waits for their ask.

## Taking Griffin's changes
- `git fetch griffin ko-1.10.1 && git merge griffin/ko-1.10.1` (remote `griffin` = Daechil/Griffin).
- Workflows deleted here stay deleted: Griffin's would build and publish the Android app from this repository.
- The lossless core lives in `shared/.../sources/lossless` here, while Griffin keeps it in `app/`;
  resolve toward `shared`.
- When `sharedUi` changed, refresh `desktopUi` file by file with a three-way merge: `sharedUi` at
  `fc742ffa` as the base, `desktopUi` as theirs, the new `sharedUi` as ours (DESKTOP_PLAN.md §3-3).
- Then run `python3 tools/ko_desktop_strings.py` for the desktop's Korean.

## Strings
- Desktop copy goes through `DesktopStrings["key", "English"]`. A key Griffin's Android catalogues have
  gets its Korean from them through `tools/ko_desktop_strings.py`; desktop-only Korean is hand-written in
  `desktopApp/src/main/resources/strings/desktop-ko.xml`. Korean copy is 해요체.
- Android strings rules, for merges that touch them: KO strings live in
  `app/src/main/res/values{,-ko}/strings_ko.xml`, added with `python3 tools/ko_strings.py add new.json`.

## Code
- Tests: `./gradlew :shared:jvmTest :desktopUi:jvmTest :desktopApp:test --offline` — all of them pass;
  a failure is a real problem.
- Secrets the desktop keeps (Claude key, lossless sessions) are sealed with DPAPI on Windows
  (`DesktopWindowsCrypto`) and never shown back or logged.

## Safety
- Never log or print API keys or lyrics; keys stay out of exports and backups.
- Nothing private in CI inputs (public logs): no personal playlist contents or Spotify ids.
- Never ask for secrets in chat.

## Working economically
- Read only the lines needed (`grep -n`, `sed -n a,bp`), batch commands, and wait on CI with one
  background command rather than repeated checks.
