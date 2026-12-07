<div align="center">

<br/>

<img src="Logo.png" alt="Griffin app icon" width="140" />

# Griffin Desktop

### Griffin의 Windows 앱 — Claude AI 가사 번역, Tidal·Qobuz 무손실

<br/>

[![Griffin](https://img.shields.io/badge/phone-Griffin-fa233b?style=for-the-badge&labelColor=0d1117)](https://github.com/Daechil/Griffin)
[![Based on](https://img.shields.io/badge/based%20on-BitChord%201.10.1-6e40c9?style=for-the-badge&labelColor=0d1117)](https://github.com/kushagrasinghx/BitChord)
[![License](https://img.shields.io/badge/license-GPLv3-blue?style=for-the-badge&labelColor=0d1117)](LICENSE)

</div>

> [!IMPORTANT]
> 휴대폰 앱 [**Griffin**](https://github.com/Daechil/Griffin)의 데스크톱판이에요. Griffin은 [BitChord](https://github.com/kushagrasinghx/BitChord) 1.10.1을 바탕으로 만든 **비공식 한국어 포크**예요.
> 원작자와는 관련이 없고, YouTube·Google·Anthropic·Tidal·Qobuz와도 관련이 없어요.
> **아직 시험 단계라 정식 릴리스는 없어요.**

---

## 기능

| | |
|---|---|
| 플레이어 | 휴대폰 Griffin과 같은 플레이어와 가사 화면을 넓은 창에 맞춰 보여줘요. |
| 가사 번역 | Claude(내 API 키) 또는 Google 번역으로 번역해요. 번역 버튼을 길게 누르면 다시 번역하고, 곡 해설도 볼 수 있어요. |
| 발음 | 무료 한글 발음, Claude 발음, 로마자 중에서 골라요. 일본어 곡은 ふ 버튼으로 후리가나(히라가나·한글)를 달아요. |
| 무손실 | Tidal·Qobuz FLAC. 인증은 기본 브라우저에서 Cloudflare 확인을 직접 마치면 돼요. |
| 같이 듣기 | 휴대폰 Griffin과 같은 방(griffin-music.party)에서 같이 들어요. |
| 소스 | YouTube Music 로그인, Tidal · Qobuz (무손실), 애드온 서버 |

## 설치 (시험 빌드)

아직 정식 릴리스가 없어요.

1. [Actions › Windows test build](../../actions/workflows/windows-test.yml)에서 가장 최근의 성공한 실행을 열어요.
2. `griffin-windows-test` 아티팩트를 받아요. GitHub 로그인이 필요하고, 14일 동안 보관돼요.
3. 압축을 풀고 `…-windows-x64-setup.exe`(설치판)나 `…-portable.zip`(설치 없이 실행)을 써요.

코드 서명이 없어서 Windows SmartScreen이 '알 수 없는 게시자' 경고를 띄울 수 있어요. **추가 정보 › 실행**을 누르면 돼요.

## Claude 설정과 요금

- **설정 › 가사 › Claude AI**에 [platform.claude.com](https://platform.claude.com)에서 만든 API 키를 넣어요.
- 키는 이 PC에만 저장되고(Windows에서는 암호화돼요) Anthropic으로만 전송돼요.
- 쓴 만큼 그 계정에 요금이 나가요. 데스크톱에는 아직 월 한도가 없어요.
- 키가 없으면 Google 번역을 써요.

## 직접 빌드하기

JDK 21이 필요해요.

```sh
./gradlew :desktopApp:run                 # 바로 실행
./gradlew :desktopApp:packageExe          # Windows 설치 파일 (Windows에서)
./gradlew :shared:jvmTest :desktopUi:jvmTest :desktopApp:test   # 테스트
```

이 저장소에는 Griffin 전체 코드와 기록이 같이 들어 있어요. 공용 코드(`shared`)를 Griffin에서 그대로 합쳐 오기 위해서예요. 여기서는 데스크톱(`desktopApp`, `desktopUi`)만 빌드해요.

## 라이선스

GPLv3 — [LICENSE](LICENSE). 원본 [BitChord](https://github.com/kushagrasinghx/BitChord)의 라이선스를 그대로 따라요.
