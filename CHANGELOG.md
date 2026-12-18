# 그리핀(Griffin Desktop) 변경 내역

빌드마다 바뀐 내용을 적어 두는 파일이에요. 각 [릴리스](https://github.com/Daechil/Griffin-Desktop/releases) 설명에도 같은 내용이 들어가요.

<!--
관리 방법
- 제목은 "## vX.Y.Z" 또는 "## vX.Y.Z-beta.N" 형식으로 시작해요.
- 수동 릴리스 워크플로(.github/workflows/windows-release.yml)가 가장 위 항목의 태그와 본문을 자동으로 추출해 GitHub Release를 생성해요.
-->

## v3.0.0-beta.1 · 2026-12-18

> [BitChord-PC](https://github.com/TeamBitChord/BitChord-PC) v1.11(Electron 45 + React 19 + TypeScript) 위로 Griffin Desktop을 전면 재구축한 첫 v3 베타 릴리스예요. 기존 Compose v2.x 소스는 `legacy-compose-v2` 브랜치에 보존되어 있어요.

### [기반] 브랜딩 · v2 MSI 자동 교체 · 업데이터 · 함께 듣기 · Connect
- **독립 앱 식별자 및 경로**: 앱 이름을 `Griffin`, 앱 ID를 `kr.daechil.griffin.desktop`, 사용자 데이터를 `%APPDATA%\Griffin`, 다운로드 경로를 `Music/Griffin`으로 분리해 원본 BitChord-PC와 충돌 없이 설치·실행할 수 있어요.
- **v2.2.0 MSI 자동 교체**: NSIS 설치기(`installer.nsh`)가 기존 Griffin Compose v2 MSI(`{ad1992be-6e7e-40a5-9896-61f3ebc62b19}`)를 자동 제거하고 `Griffin-<버전>-windows-x64-setup.exe`로 전환해요.
- **SemVer 2.0.0 자동 업데이터**: `Daechil/Griffin-Desktop` 릴리스의 정식·베타 채널을 지원하고 다운로드 크기·SHA-256 검증을 거쳐 안전하게 업데이트해요.
- **함께 듣기 & Connect**: 기본 함께 듣기 서버와 초대 링크를 `https://griffin-music.party`로 맞췄고(실시간 접속자 핑 기본 비활성화), 같은 네트워크의 Android Griffin과 페어링하는 Connect 연동을 유지해요.

### [매칭] 엄격한 TrackMatcher · 원어명 폴백 · 애드온 User-Agent
- **Android 동등 매칭 규칙**: Android Griffin과 동일한 `matchGolden.json` 기반 `TrackMatcher` 규칙을 적용해 라이브·리믹스·커버 등 오매칭을 걸러 내요.
- **OriginalNames 폴백**: 번역된 제목·아티스트로 매칭이 어려울 때 원어명 조회로 재시도해 해외 음원 매칭 정확도를 높였어요.
- **애드온별 User-Agent**: 각 외부 애드온마다 사용자 지정 `User-Agent` 헤더를 설정하고 초기화할 수 있어요.

### [무손실] 내장 Tidal · Qobuz FLAC 엔진
- **내장 무손실 소스**: 외부 애드온 서버 없이 `api.zarz.moe` 기반 Tidal·Qobuz 무손실 스트리밍을 설정에서 바로 켜고 한 번에 인증할 수 있어요.
- **수동 Turnstile 인증 및 세션 보호**: OS 기본 브라우저(또는 격리된 수동 창)에서 Cloudflare 확인을 마치면 루프백으로 세션을 안전하게 이어받고, `session_secret`은 OS 보안 저장소(`safeStorage`)에 암호화 보관해요.
- **만료 알림 및 자동 재인증**: 세션 만료 전 갱신 버튼과 창 포커스 시 자동 재인증 안내를 지원해요.

### [UI · 현지화] 전체 한국어 해요체 · 영어 전환 · Pretendard · 다크 트레이
- **한국어 해요체 UI & 즉시 언어 전환**: 렌더러, 시스템 트레이, 작업 표시줄, 다운로드·설정·오류 화면을 자연스러운 한국어 해요체로 현지화했고, **화면 및 모양**에서 한국어·영어를 바로 바꿀 수 있어요.
- **Pretendard 서체 & Griffin 브랜딩**: 앱과 다크 트레이 팝업에 Pretendard(SIL OFL 1.1)를 번들하고, Griffin 아이콘 PNG·Discord 활동 표시·GPLv3 출처 고지를 정비했어요.
- **화면 레이아웃 및 빈 상태 다듬기**: 비로그인 `/home` 화면과 빈 앨범 안내 문구를 개선하고, `1280×820` 창 크기에서 우측 사이드 패널이 겹치지 않도록 레이아웃을 조정했어요.

### [AI 가사] 번역 · 발음 · 일본어 후리가나 · 곡 해설
- **Claude 보안 프록시 & Google 번역 폴백**: Anthropic API 키는 Electron Main에서 `safeStorage`로 암호화 관리해 렌더러·DOM에 노출되지 않으며, Haiku/Sonnet 번역과 월간 USD 예산 한도 초과·오류 시 Google 번역 자동 전환을 지원해요.
- **오프라인 한글 발음 & 일본어 후리가나**: 무료 오프라인 한글 발음, 로마자, Claude 발음과 일본어 한자 `<ruby>` 후리가나(히라가나/한글)를 가사 화면에 표시해요.
- **곡 해설 & 웹 배경 조사**: 곡 요약·상세 해설·주요 구절과 위키 우선 웹 배경 정보(신뢰도 배지·표현 해설·출처 포함)를 모달로 볼 수 있어요.

### [보안 · 패키징] IPC 가드 · 저장소 보호 · 라이선스 번들링
- **보안 하드닝**: 모든 특권 IPC 핸들러에 `fromPage(event)` origin 검증을 적용하고, 인증 URL 허용 목록과 업데이트 다운로드 URL·SHA-256 검증을 강화했어요. OS 보안 저장소 오류 시 기존 API 키와 무손실 세션을 덮어쓰지 않고 보존해요.
- **패키징 & 라이선스 검증**: `LICENSE`(GPLv3), `licenses/PRETENDARD_OFL_LICENSE.txt`(SIL OFL 1.1), Pretendard 폰트, 트레이·아이콘 에셋, WASAPI 네이티브 모듈 번들링을 자동 테스트로 검증해요.
- **실행 경로 및 API 키 검증 보강**: `--user-data-dir` CLI 경로 지정을 지원하고, Claude API 키 저장 시 `sk-ant-` 접두사 형식을 검증해요.
