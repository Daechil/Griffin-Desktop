<div align="center">

<br/>

<img src="Logo.png" alt="Griffin app icon" width="140" />

# Griffin Desktop

### Griffin의 Windows 데스크톱 앱 — Claude AI 가사 번역 · Tidal·Qobuz 무손실 · 함께 듣기

<br/>

[![Latest release](https://img.shields.io/github/v/release/Daechil/Griffin-Desktop?style=for-the-badge&labelColor=0d1117&label=release)](https://github.com/Daechil/Griffin-Desktop/releases/latest)
[![Beta](https://img.shields.io/github/v/release/Daechil/Griffin-Desktop?include_prereleases&filter=*-beta*&style=for-the-badge&labelColor=0d1117&label=beta&color=orange)](https://github.com/Daechil/Griffin-Desktop/releases)
[![Griffin](https://img.shields.io/badge/Android-Griffin-fa233b?style=for-the-badge&labelColor=0d1117)](https://github.com/Daechil/Griffin)
[![Based on](https://img.shields.io/badge/based%20on-BitChord%201.10.1-6e40c9?style=for-the-badge&labelColor=0d1117)](https://github.com/kushagrasinghx/BitChord)
[![License](https://img.shields.io/badge/license-GPLv3-blue?style=for-the-badge&labelColor=0d1117)](LICENSE)

</div>

> [!IMPORTANT]
> 안드로이드 앱 [**Griffin**](https://github.com/Daechil/Griffin)의 Windows 데스크톱판이에요. [BitChord](https://github.com/kushagrasinghx/BitChord) **1.10.1**을 바탕으로 만든 **비공식 한국어 포크**예요.
> 원작자와는 관련이 없고, YouTube·Google·Anthropic·Tidal·Qobuz와도 관련이 없어요.
> 현재 **2.2 정식 릴리스(v2.2.0)**가 [GitHub Releases](https://github.com/Daechil/Griffin-Desktop/releases/latest)에 올라와 있어요.

---

## 주요 기능

| | |
|---|---|
| **플레이어 & Windows 창** | 넓은 창에 맞춘 플레이어·2열 설정·Pretendard 글꼴, 통일된 다크 UI와 데스크톱 호버·클릭 피드백, Windows 기본 창 프레임(Mica/Acrylic), SMTC 미디어 제어와 WASAPI 오디오 브리지를 지원해요. |
| **다크 시스템 트레이 팝업** | 시스템 트레이 아이콘을 우클릭하면 Griffin 다크 테마의 플로팅 팝업이 열려 현재 곡의 앨범 커버와 이전·재생/일시중지·다음 버튼을 바로 조작할 수 있어요. |
| **브라우저 로그인 & AutoMix** | 내장 웹 엔진 대신 PC에 설치된 Chrome·Edge·Brave·Vivaldi(CDP)로 YouTube Music·Spotify에 안전하게 로그인(패스키/Windows Hello 지원)하고 클립보드(cURL·fetch·Cookie) 붙여넣기도 지원해요. AutoMix 모델(약 23 MB)은 기본 설치판에 포함하지 않고 **설정 › 재생**에서 필요할 때 온디맨드로 내려받아 가볍게 유지할 수 있어요. |
| **Claude 가사 번역 & 해석** | Claude(내 API 키) 또는 Google 번역으로 번역해요. 번역 버튼을 길게 누르면 다시 번역하고, 곡 해설도 볼 수 있어요. |
| **발음 & 후리가나** | 무료 한글 발음, Claude 발음, 로마자 중에서 골라요. 일본어 곡은 `ふ` 버튼으로 후리가나(히라가나·한글)를 달아요. |
| **무손실 재생** | Tidal·Qobuz FLAC 재생을 지원해요. 빠른 시작을 위해 먼저 일반 음원(Opus)으로 재생한 뒤 FLAC으로 자동 교체되며(전환 순간 잠깐 끊기듯이 들릴 수 있어요), 기본 브라우저에서 Cloudflare 확인을 마친 뒤 인증 정보는 Windows DPAPI로 안전하게 암호화해 저장해요. |
| **함께 듣기** | 휴대폰 Griffin과 같은 서울 서버(`griffin-music.party`)에서 실시간으로 같이 들을 수 있어요. |
| **자동 업데이트** | 새 버전이 나오면 백그라운드에서 `.msi` 설치 파일을 받아 **SHA-256 검증** 후 자동으로 설치·재실행해요. **베타 버전 받기** 채널도 설정에서 바로 켜고 끌 수 있어요. |

---

## 설치 (Windows x64)

1. [**GitHub Releases**](https://github.com/Daechil/Griffin-Desktop/releases/latest)에서 최신 버전 파일을 받아요.
   - `Griffin-<버전>-windows-x64.msi` 또는 `Griffin-<버전>-windows-x64-setup.exe` (**설치판** — 권장: 바탕화면/시작 메뉴 등록 및 자동 업데이트 지원)
   - `Griffin-<버전>-windows-x64-portable.zip` (**무설치판** — 압축을 풀고 `Griffin.exe` 실행)
2. 코드 서명이 없어서 Windows SmartScreen이 '알 수 없는 게시자' 경고를 띄울 수 있어요. **추가 정보 › 실행**을 누르면 정상 설치돼요.
3. `v2.0.0` 이상 설치판을 쓰면 **설정 › 일반 › 업데이트**에서 다음 정식/베타 버전을 자동으로 내려받고 적용할 수 있어요.

---

## Claude 설정과 요금

- **설정 › 가사 › Claude AI**에 [platform.claude.com](https://platform.claude.com)에서 만든 API 키를 넣어요.
- 키는 이 PC에만 저장되고(Windows에서는 **DPAPI**로 암호화돼요) Anthropic API로만 전송돼요.
- 사용한 만큼 본인 계정에 요금이 청구되며, **월 사용 한도와 실시간 사용량 추적**(웹 검색·프롬프트 캐시 포함)을 설정에서 바로 관리할 수 있어요.
- 키가 없으면 무료 Google 번역을 써요.

---

## 직접 빌드하기

JDK 21이 필요해요 *(Windows 네이티브 DLL(`smtc`/`window`/`analysis`)까지 빌드하려면 `cmake`, `ninja`, MinGW `g++`가 필요해요)*.

```sh
./gradlew :desktopApp:run                                         # 바로 실행
./gradlew :desktopApp:packageExe                                  # Windows 설치 파일 (Windows에서)
./gradlew :shared:jvmTest :desktopUi:jvmTest :desktopApp:test     # 단위 테스트
```

이 저장소에는 공용 코드(`shared`)와 데스크톱 UI/앱(`desktopUi`, `desktopApp`)이 함께 들어 있어요. Android 앱은 [Daechil/Griffin](https://github.com/Daechil/Griffin)에서 빌드해요.

## 라이선스

GPLv3 — [LICENSE](LICENSE). 원본 [BitChord](https://github.com/kushagrasinghx/BitChord)의 라이선스를 그대로 따라요.
