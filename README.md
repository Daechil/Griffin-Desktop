<div align="center">

<br/>

<img src="Logo.png" alt="Griffin app icon" width="140" />

# Griffin Desktop (v3)

### Griffin의 데스크톱 앱 — [BitChord-PC](https://github.com/TeamBitChord/BitChord-PC) 기반 비공식 한국어 포크

<br/>

[![Latest release](https://img.shields.io/github/v/release/Daechil/Griffin-Desktop?style=for-the-badge&labelColor=0d1117&label=release)](https://github.com/Daechil/Griffin-Desktop/releases/latest)
[![Beta](https://img.shields.io/github/v/release/Daechil/Griffin-Desktop?include_prereleases&filter=*-beta*&style=for-the-badge&labelColor=0d1117&label=beta&color=orange)](https://github.com/Daechil/Griffin-Desktop/releases)
[![Android Griffin](https://img.shields.io/badge/Android-Griffin-fa233b?style=for-the-badge&labelColor=0d1117)](https://github.com/Daechil/Griffin)
[![Modified from](https://img.shields.io/badge/modified%20from-BitChord--PC%20v1.11-6e40c9?style=for-the-badge&labelColor=0d1117)](https://github.com/TeamBitChord/BitChord-PC)
[![License](https://img.shields.io/badge/license-GPLv3-blue?style=for-the-badge&labelColor=0d1117)](LICENSE)

</div>

> [!IMPORTANT]
> 안드로이드 앱 [**Griffin**](https://github.com/Daechil/Griffin)의 데스크톱판(v3, Electron 45 + React 19 + TypeScript 기반)이에요.
> [TeamBitChord/BitChord-PC](https://github.com/TeamBitChord/BitChord-PC)(GPLv3)에서 **수정·파생된 비공식 한국어 포크**이며, 원작자(Kushagra Singh · TeamBitChord)나 YouTube·Google·Spotify·Discord·Apple·Tidal·Qobuz·Anthropic과는 관련이 없어요.
> 기존 Compose Desktop v2.x 소스는 `legacy-compose-v2` 브랜치에 보존되어 있어요.

---

## 주요 기능 (v3.0.0-beta.1)

- **BitChord-PC Electron 기반 & 독립 환경**: Electron 45 + React 19 기반으로 재구축했으며, 독립 앱 ID(`kr.daechil.griffin.desktop`) · `%APPDATA%\Griffin` · `Music/Griffin`을 사용해 원본 BitChord-PC와 충돌 없이 함께 설치·실행할 수 있어요.
- **엄격한 트랙 매칭 & 원어명 폴백**: Android Griffin과 동일한 골든 규칙(`matchGolden.json`) 기반 `TrackMatcher`와 다국어 `OriginalNames` 폴백, 애드온별 사용자 지정 `User-Agent`를 지원해 엉뚱한 리믹스·커버 오매칭을 줄여요.
- **내장 Tidal · Qobuz 무손실 스트리밍**: 외부 애드온 서버를 따로 띄우지 않고 `api.zarz.moe` 기반 내장 Tidal·Qobuz FLAC 스트리밍을 바로 켤 수 있어요. 세션 비밀값은 OS 보안 저장소(`safeStorage`)에 암호화 보관하며, 브라우저(또는 격리된 앱 내 창)에서 직접 하는 Cloudflare 확인과 만료 시 자동 재인증을 지원해요.
- **한국어 해요체 UI · 영어 전환 · Pretendard · 다크 트레이**: 앱 전체와 다크 시스템 트레이, Windows 작업 표시줄 버튼까지 자연스러운 한국어 해요체로 구성했고, **설정 › 화면 및 모양**에서 한국어/영어를 바로 전환할 수 있어요. Pretendard 폰트를 내장해 한글 가독성을 높였어요.
- **AI 가사 번역 · 발음 · 후리가나 · 곡 해설**:
  - **Claude / Google 번역**: Electron Main 보안 프록시로 Anthropic API 키를 OS 보안 저장소에 격리해 보관하며(DOM·렌더러에 절대 노출 안 함), Haiku/Sonnet 번역과 월간 USD 예산 한도 도달·오류 시 Google 번역 자동 폴백을 지원해요.
  - **발음 표기 & 일본어 후리가나**: 오프라인 무료 한글 발음, 로마자, Claude 따라 부르기 발음과 일본어 한자 위 `<ruby>` 후리가나(히라가나/한글)를 가사 화면에 바로 겹쳐 보여 줘요.
  - **곡 해설 & 웹 배경 조사**: 곡의 전체 의미, 주요 구절 해설, 위키 기반 웹 배경 정보와 신뢰도 배지를 모달로 확인할 수 있어요.
- **함께 듣기 (Listen Together)**: 기본 서버와 초대 링크가 `https://griffin-music.party`로 설정되어 휴대폰 Griffin과 실시간으로 같이 들을 수 있어요.
- **휴대폰 연결 (Connect)**: 같은 Wi-Fi·핫스팟·USB 테더링의 Android Griffin 앱과 페어링해 재생 제어와 기기 연동을 지원해요.
- **v2.2.0 MSI 자동 교체 & 자동 업데이트**: Windows x64 설치 파일(`Griffin-<버전>-windows-x64-setup.exe`) 실행 시 기존 Compose v2.x MSI(`{ad1992be-6e7e-40a5-9896-61f3ebc62b19}`)를 자동 제거하고 v3로 전환해요. `Daechil/Griffin-Desktop` 릴리스를 SemVer 2.0.0(정식/베타 채널)과 크기·SHA-256 검증으로 안전하게 업데이트해요. *(macOS·Linux 빌드 설정은 저장소에 보존되어 있으며 추후 활성화 예정이에요.)*

> [!NOTE]
> - v2.x에서 v3.x로 전환할 때 기존 설정·로그인·캐시는 자동 이전되지 않아요. 설치 후 다시 로그인해 주세요.
> - 현재 베타 빌드는 미서명 상태이므로 Windows SmartScreen 경고가 뜰 수 있어요(**추가 정보 › 실행**). 모든 릴리스에는 `SHA256SUMS`와 GitHub build provenance attestation이 함께 제공돼요.

---

## 개발 및 테스트

Node.js 22 이상과 `pnpm`(Corepack 권장)이 필요해요.

```sh
corepack enable
corepack pnpm install
corepack pnpm -r typecheck
corepack pnpm -r test
corepack pnpm --filter @bitchord/desktop build:app
corepack pnpm --filter @bitchord/desktop dev
```

릴리스는 푸시 시 자동 실행되지 않고 `.github/workflows/windows-release.yml`의 수동 `workflow_dispatch`로만 배포해요.

---

## 라이선스 및 고지 (License & Attribution)

- **라이선스**: **GNU General Public License v3.0 (GPLv3)** — 자세한 내용은 [LICENSE](LICENSE)를 참고해 주세요.
- **원본 프로젝트 (Modified from BitChord-PC)**: 이 프로젝트는 [TeamBitChord/BitChord-PC](https://github.com/TeamBitChord/BitChord-PC) (Copyright © Kushagra Singh & BitChord contributors, GPLv3)를 바탕으로 수정하여 재배포하는 파생 소프트웨어예요.
- **서체 라이선스 (Pretendard)**: 번들된 Pretendard 폰트는 **SIL Open Font License 1.1**에 따라 제공돼요. 전문은 [licenses/PRETENDARD_OFL_LICENSE.txt](licenses/PRETENDARD_OFL_LICENSE.txt)에서 확인할 수 있어요.
- **면책**: Griffin은 미디어 파일을 호스팅·재배포하지 않는 서드파티 클라이언트이며, 사용에 따른 책임은 사용자에게 있어요.
