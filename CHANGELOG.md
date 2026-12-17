# 그리핀(Griffin Desktop) 변경 내역

빌드마다 바뀐 내용을 적어 두는 파일이에요. 각 [릴리스](https://github.com/Daechil/Griffin-Desktop/releases) 설명에도 같은 내용이 들어가요.

<!--
관리 방법
- 제목은 "## vX.Y.Z" 또는 "## vX.Y.Z-beta.N" 형식으로 시작해요.
- 수동 릴리스 워크플로(.github/workflows/windows-release.yml)가 가장 위 항목의 태그와 본문을 자동으로 추출해 GitHub Release를 생성해요.
-->

## v3.0.0-beta.1 · 2026-12-17

> [BitChord-PC](https://github.com/TeamBitChord/BitChord-PC) v1.11(Electron 기반) 위로 Griffin Desktop을 재구축하는 Phase 0 기반 릴리스예요. 기존 Compose v2.x는 `legacy-compose-v2` 브랜치에 보존되어 있어요.

### [기반] Griffin 브랜딩 · 설치 교체 · 업데이터 · 함께 듣기
- **앱 식별자 및 경로 분리**: 앱 이름을 `Griffin`, 앱 ID를 `kr.daechil.griffin.desktop`, 음악 폴더를 `Music/Griffin`, 사용자 데이터를 `%APPDATA%\Griffin`으로 분리했어요.
- **v2.2.0 MSI 자동 교체 준비**: NSIS 설치기(`installer.nsh`)에 기존 Griffin Compose v2의 MSI `upgradeUuid`(`{ad1992be-6e7e-40a5-9896-61f3ebc62b19}`)를 적용하고 Windows 설치 파일명을 `-windows-x64-setup.exe`로 맞췄어요.
- **자동 업데이트(정식/베타 채널)**: `Daechil/Griffin-Desktop` 릴리스를 SemVer 2.0.0(프리릴리스 포함) 기준으로 확인하고, 크기·SHA-256 검증과 베타 채널 스위치를 지원해요.
- **함께 듣기 기본 서버**: 기본 서버와 초대 링크를 `https://griffin-music.party`로 설정하고, 실시간 접속자 핑은 기본적으로 비활성화했어요.
- **라이선스**: 원작 [BitChord-PC](https://github.com/TeamBitChord/BitChord-PC)에서 수정된 비공식 한국어 포크이며 GPLv3 라이선스를 유지해요.
