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
> 안드로이드 앱 [**Griffin**](https://github.com/Daechil/Griffin)의 데스크톱판(v3, Electron 기반)이에요.
> [TeamBitChord/BitChord-PC](https://github.com/TeamBitChord/BitChord-PC)(GPLv3)에서 **수정·파생된 비공식 한국어 포크**이며, 원작자(Kushagra Singh · TeamBitChord)나 YouTube·Google·Spotify·Discord·Apple과는 관련이 없어요.
> 기존 Compose Desktop v2.x 소스는 `legacy-compose-v2` 브랜치에 보존되어 있어요.

---

## 주요 변경 및 특징 (v3)

- **Windows x64 우선 지원**: 설치 파일(`Griffin-<버전>-windows-x64-setup.exe`) 실행 시 기존 Compose v2.x MSI(`{ad1992be-6e7e-40a5-9896-61f3ebc62b19}`)를 자동 제거하고 v3로 전환해요. *(macOS·Linux 빌드 설정은 저장소에 보존되어 있으며 추후 활성화 예정이에요.)*
- **독립 앱 ID 및 경로**: `kr.daechil.griffin.desktop` · `%APPDATA%\Griffin` · `Music/Griffin`을 사용해 원본 BitChord-PC와 충돌 없이 설치·실행할 수 있어요.
- **자동 업데이트 (정식 / 베타 채널)**: `Daechil/Griffin-Desktop` 릴리스를 SemVer 2.0.0 기준으로 확인하고 크기·SHA-256을 검증한 뒤 업데이트해요.
- **함께 듣기 (Listen Together)**: 기본 서버와 초대 링크가 `https://griffin-music.party`로 설정되어 휴대폰 Griffin과 바로 연동할 수 있어요.

> [!NOTE]
> v2.x에서 v3.x로 전환할 때 기존 설정·로그인·캐시는 자동 이전되지 않아요. 설치 후 다시 로그인해 주세요.
> 현재 베타 빌드는 미서명 상태이므로 Windows SmartScreen 경고가 뜰 수 있어요(**추가 정보 › 실행**). 릴리스에는 `SHA256SUMS`와 GitHub build provenance attestation이 함께 제공돼요.

---

## 개발 및 테스트

Node.js 22 이상과 `pnpm`(Corepack 권장)이 필요해요.

```sh
corepack enable
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @bitchord/desktop dev
```

릴리스는 푸시 시 자동 실행되지 않고 `.github/workflows/windows-release.yml`의 수동 `workflow_dispatch`로만 배포해요.

---

## 라이선스 및 고지 (License & Attribution)

- **라이선스**: **GNU General Public License v3.0 (GPLv3)** — 자세한 내용은 [LICENSE](LICENSE)를 참고해 주세요.
- **원본 프로젝트**: 이 프로젝트는 [TeamBitChord/BitChord-PC](https://github.com/TeamBitChord/BitChord-PC) (Copyright © Kushagra Singh & BitChord contributors, GPLv3)를 바탕으로 수정하여 재배포하는 파생 소프트웨어예요.
- **면책**: Griffin은 미디어 파일을 호스팅·재배포하지 않는 서드파티 클라이언트이며, 사용에 따른 책임은 사용자에게 있어요.
