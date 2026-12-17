# Griffin Desktop v3 — 에이전트 규칙

## 1. 개요 및 기술 스택
- **Griffin Desktop v3**: [TeamBitChord/BitChord-PC](https://github.com/TeamBitChord/BitChord-PC)(GPLv3) 기반의 비공식 한국어 데스크톱 포크예요.
- **스택**: Electron 45, React 19, TypeScript 7, Vite 8, Vitest 5(`happy-dom`), Tailwind CSS 4, pnpm 12 모노레포 (`Node.js >= 22`, Corepack 사용).
- **브랜치 구성**: v3 작업 브랜치는 `v3/bitchord-pc`, 기존 Compose Desktop v2.x 소스는 `legacy-compose-v2` 브랜치에 보존되어 있어요. Android 앱은 `Daechil/Griffin` 저장소에서만 빌드·배포해요.

## 2. 모노레포 구조
- `app/`: React 19 + Vite 렌더러 UI
  - `app/src/griffin/`: Griffin 전용 기능 (`trackMatcherRules.ts`, `matchGolden.json`, `originalNames.ts`, `colophon.ts`, `lossless/`, `lyrics/`)
  - `app/src/i18n/`: 한국어(`ko.ts`)·영어(`en.ts`) UI 사전과 런타임 로케일 스토어(`index.ts`)
- `desktop/`: Electron 45 메인·프리로드 프로세스, 트레이(`tray.html`/Pretendard 폰트), 작업 표시줄, 업데이터, Connect, WASAPI 단독 오디오 네이티브 모듈, NSIS 패키징(`electron-builder.yml`, `build/installer.nsh`)
  - `desktop/src/griffin/`: 내장 무손실 엔진(`lossless/`), Claude 보안 프록시(`claude/`), SemVer 업데이터(`updateSemver.ts`), 패키징 테스트(`packaging.test.ts`)
  - `desktop/src/i18n/`: 메인 프로세스·트레이·다이얼로그 한·영 사전
- `shared/`: 패키지 공용 타입·브리지·Connect 프로토콜·Griffin 브랜드 상수(`@bitchord/shared/griffin`)·i18n 헬퍼(`@bitchord/shared/i18n`)
- `extension/`: 브라우저 확장 패키지 및 데스크톱 메인이 재사용하는 디스패치·규칙·Discord 라이브러리(`extension/lib/`)
- `.github/workflows/windows-release.yml`: Windows x64 수동 릴리스 워크플로(`workflow_dispatch` 전용)
- `CHANGELOG.md`, `LICENSE` (GPLv3), `licenses/PRETENDARD_OFL_LICENSE.txt` (SIL OFL 1.1)

## 3. 빌드·검증 명령어
모든 검증은 저장소 루트에서 실행해요.
- **전체 타입체크 (4개 패키지)**: `corepack pnpm -r typecheck`
- **전체 단위·통합 테스트**: `corepack pnpm -r test`
- **데스크톱 앱(렌더러 + 메인) 빌드**: `corepack pnpm --filter @bitchord/desktop build:app`
- **워크스페이스 전체 빌드**: `corepack pnpm -r build`
- **로컬 개발 실행**: `corepack pnpm --filter @bitchord/desktop dev`
- **앱/트레이 아이콘 PNG 재생성**: `corepack pnpm --filter @bitchord/desktop icon`

## 4. 업스트림 추적 및 격리 규칙
- **원격 저장소**: `origin` = `Daechil/Griffin-Desktop`, `upstream` = `TeamBitChord/BitChord-PC`.
- **코드 격리**: Griffin 전용 모듈은 `griffin/` 및 `i18n/` 디렉터리에 두고, 업스트림 파일을 수정할 때는 반드시 `// GRIFFIN:` 주석 마커를 남겨 업스트림 머지 시 변경 지점을 빠르게 추적할 수 있게 해요.
- **Android 매칭 동등성**: `app/src/griffin/matchGolden.json`은 Android `Griffin` 저장소의 골든 픽스처와 **바이트 단위 동일성(byte-identical parity)**을 유지해요.
- **한국어 i18n 및 브랜드 규칙**:
  - 모든 사용자 답변과 UI 한국어 문자열(`ko.ts`, `desktop/src/i18n/`)은 **해요체**를 사용해요(합쇼체 금지).
  - `en.ts`와 `ko.ts`는 1:1 키 동등성과 `{placeholder}` 집합 일치를 유지하며, `app/src/i18n/i18n.test.ts`로 검증해요.
  - GPLv3 출처 고지 허용 키(`colophon.upstream`, `colophon.notice`)를 제외하고 UI 문자열에 `BitChord` 브랜딩을 남기지 않아요.
- **앱 식별자·경로 격리**: 앱 이름 `Griffin`, 앱 ID `kr.daechil.griffin.desktop`, 사용자 데이터 `%APPDATA%\Griffin`, 다운로드 경로 `Music/Griffin`, 기존 v2 MSI 교체 코드 `{ad1992be-6e7e-40a5-9896-61f3ebc62b19}`를 유지해요.

## 5. 보안·안전 불변 규칙
- **`safeStorage` 비밀 격리**: Tidal/Qobuz 무손실 `session_secret`(`griffin-lossless.json`)과 Anthropic API 키(`griffin-claude.json`)는 Electron Main에서 OS `safeStorage`로만 암호화·보관해요. 렌더러·DOM·로그·진단·내보내기·커밋에 절대 평문을 노출하지 않으며, 보안 저장소 오류 시 기존 키/세션을 덮어쓰지 않고 보존해요.
- **`fromPage(event)` IPC 가드**: 모든 특권 IPC 핸들러(`bitchord-bridge:call`, `griffin-lossless:*`, `griffin-claude:*` 등)는 `fromPage(event)`로 메인 `BrowserWindow`와 허용 origin(`app://bitchord` 또는 `--dev`의 `http://localhost:5173`)을 검증해야 해요.
- **수동 Turnstile 경계**: `api.zarz.moe` Cloudflare Turnstile 확인은 사용자의 OS 기본 브라우저 또는 격리된 수동 창(`persist:griffin-zarz`, 허용 도메인 필터 + `sandbox: true`)에서만 사용자가 직접 완료해요. 스크립트 주입, 자동 클릭, 헤더/쿠키 변조, 우회 시도는 절대 금지해요.
- **빌드·푸시·릴리스 금지 원칙**: 사용자가 명시적으로 **"빌드해"**라고 지시하기 전에는 `main` / `beta` 브랜치 푸시, 릴리스 인스톨러 패키징(`electron-builder`), GitHub 릴리스 배포(`.github/workflows/windows-release.yml`)를 절대 실행하지 않아요.
- **CHANGELOG 파서 호환**: `CHANGELOG.md` 최상단 버전 헤딩은 `## vX.Y.Z` 또는 `## vX.Y.Z-beta.N` 형식(예: `## v3.0.0-beta.1 · YYYY-MM-DD`)을 유지하고, 내부 소제목에는 `### `만 사용해 `windows-release.yml`의 태그·릴리스 노트 추출이 깨지지 않게 해요.
- **라이선스 유지**: 패키징 및 앱 고지에서 GPLv3(`LICENSE`), BitChord-PC 수정 파생 고지, Pretendard SIL OFL 1.1(`licenses/PRETENDARD_OFL_LICENSE.txt`)을 누락하지 않아요.
