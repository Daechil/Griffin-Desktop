# Griffin 윈도우 앱 계획

2026-12-05 밤사이 작업 기준 초안이에요. 브랜치는 `claude/desktop-upstream`이고, `ko-1.10`·`main`·`beta`는 건드리지 않았어요.

## 1. 결론

원본 BitChord가 10월에 지운 데스크톱 앱(`desktopApp`, `desktopUi`)을 Griffin 위에 되살리는 방식(B)으로 가요.
GripS 데스크톱을 옮기는 방식(A)은 GripS의 `shared` 리팩터링까지 같이 가져와야 해서 "Griffin 기반" 원칙과 맞지 않아요.

| | A. GripS 데스크톱 이식 | **B. 원본 데스크톱 복원** | C. 웹 플레이어 |
|---|---|---|---|
| Griffin `shared`에 붙였을 때 | 컴파일 오류 387개 | **오류 1개 (고침)** | 해당 없음 |
| 필요한 것 | GripS의 AppSettings·인식·AutoMix 화면·리버브 등을 `shared`로 옮기는 리팩터링 | 없음 | 브라우저 확장 프로그램 |
| 테스트 | 해 보지 못함 | desktopUi 42개, desktopApp 350개 통과 | – |
| 무손실(Tidal/Qobuz) | 있음 (GripS 방식) | 없음 | 없음 |

GripS 데스크톱에만 있는 개선(114개 커밋)은 B 위에 필요한 것만 골라서 나중에 가져와요.

## 2. 밤사이 한 일 (`claude/desktop-upstream`)

1. 원본 데스크톱 복원 (`e4dd63d8^` 기준, Kotlin 약 6만 7천 줄). 지금 `shared`에 새로 생긴 `EntityType.OTHER`만 처리했어요.
2. 이름과 설치 ID를 Griffin으로 바꿨어요. 패키지 이름, Windows 업그레이드 UUID, 시작 메뉴 그룹, 창 제목, 트레이 이름이 Griffin이에요.
   그래서 BitChord 데스크톱이 깔려 있어도 덮어쓰지 않고 따로 설치돼요.
3. 업데이트 확인을 Griffin 릴리스로 돌렸어요(12-05에 `Daechil/Griffin-Desktop` 릴리스로 바꿨어요). 릴리스에 Windows 설치 파일이 있을 때만 업데이트를 알려요.
4. 한국어를 넣었어요.
   - 공유 문구 755개: 안드로이드 Griffin의 한국어를 그대로 가져와요(`tools/ko_desktop_strings.py`로 다시 만들 수 있어요).
   - 데스크톱 전용 문구 136개: 해요체로 새로 번역했어요(`desktop-ko.xml`).
   - 설정 → 언어에 "한국어"가 생겼고, 한국어 Windows에서는 자동으로 한국어로 나와요.
   - 테스트를 추가했어요(Griffin 이름, 해요체, 서식 인자 확인).
5. Griffin 아이콘을 넣었어요. `tools/griffin_icon.py --desktop`으로 창, 도구 막대, 설치 파일(.ico/.png/.icns) 아이콘을 그려요.
6. 같이 듣기 서버를 안드로이드와 같은 `griffin-music.party`로 맞췄어요(CI 빌드 환경 변수).
   그래서 PC와 폰이 같은 방에 들어갈 수 있어요.
   - 초대 링크도 안드로이드처럼 `griffin-music.party/invite/코드`(Griffin을 여는 페이지)로 나가요. 원래는 원본 BitChord 페이지로 나갔어요.
   - 이 링크를 코드 칸에 붙여넣으면 코드만 읽어요. 원래는 `HTTPSG` 같은 엉뚱한 코드가 됐어요.
   - 같이 듣기 창 문구 30개도 한국어로 옮겼어요.
7. Windows 시험 빌드 워크플로(`windows-test.yml`)를 추가했어요. 이 브랜치에 푸시할 때만 돌고, 설치 파일은 워크플로 아티팩트(14일 보관)로만 올려요. 릴리스는 만들지 않고 비밀 키도 쓰지 않아요.

## 2-1. Windows 시험 빌드 결과
- 2번째 실행(`1.10.1-desktop.2`)이 성공했어요: https://github.com/Daechil/Griffin/actions/runs/47361940442
  - 패키징은 6분 42초 걸렸어요(Gradle 캐시 덕분. 첫 실행은 17분 37초).
  - Windows에서 `shared`, `desktopUi`, `desktopApp` 테스트가 모두 통과했어요.
  - 분석기 DLL, AutoMix 모델, 미디어 키(SMTC) DLL이 jar에 들어 있는지도 확인했어요.
- 아티팩트 `griffin-windows-test` 하나에 세 파일이 들어 있어요. 2026-12-18까지 받을 수 있어요.

  | 파일 | 크기 |
  |---|---|
  | `Griffin-1.10.1-desktop.2-windows-x64-setup.exe` (설치 프로그램) | 약 340MB |
  | `Griffin-1.10.1-desktop.2-windows-x64.msi` | 약 340MB |
  | `Griffin-1.10.1-desktop.2-windows-x64-portable.zip` (설치 없이 실행) | 약 336MB |

  아티팩트를 받으면 세 파일이 한 zip(약 1GB)으로 묶여 와요. 원본 BitChord 1.8의 Windows 설치 파일도 약 320MB였어요(JRE, FFmpeg, ONNX가 들어 있어서 커요).
- 첫 실행에서는 테스트 2개가 실패했어요. 데스크톱이 아니라 Griffin의 Spotify 매칭 테스트였어요.
  이 테스트들은 앨범·영상 검색을 실제 YouTube Music으로 보내고 있었어요. 서버에서는 결과가 비어서 통과했고, CI에서는 결과가 와서 실패했어요.
  이 브랜치에서 테스트를 네트워크 없이 돌게 고쳤어요. `ko-1.10`에도 같은 테스트가 있지만, 밤사이에는 손대지 않았어요.

## 3. 남은 단계 (순서 제안)

### 3-1. 실제 PC에서 확인 (사용자)
- 설치 → 실행 → YouTube Music 로그인(브라우저 세션 가져오기 또는 쿠키 붙여넣기) → 재생, 가사, AutoMix, 미디어 키(SMTC)
- 폰 Griffin과 같이 듣기 방 만들기/참여

### 3-2. 한국어 마무리
- 코드에 바로 박힌 영어 문구는 거의 다 옮겼어요. 남은 건 Spotify, Last.fm 같은 서비스 이름이에요.
- `desktopUi` 쪽 문구는 앱 언어 설정이 아니라 Windows 언어를 따라요(원본도 같음). 한국어 Windows에서는 문제없어요.

### 3-3. Griffin 기능 (데스크톱에 넣은 것)
- **무손실 소스(Tidal/Qobuz)**: 안드로이드의 무손실 코어를 `shared`로 옮겨 폰과 데스크톱이 같이 써요.
  - 인증은 GripS 방식이에요. Griffin이 내 PC에서만 열리는 1회용 페이지를 띄우면, 기본 브라우저에서 Cloudflare 확인을 직접 마치면 돼요. 결과는 Griffin이 알아서 받아요.
  - 세션은 Windows DPAPI로 암호화해 저장해요.
  - 자동 재인증(창을 앞으로 가져올 때), 마지막 1시간 자동 연장, 만료 알림이 들어 있어요.
  - Windows에서 Tidal FLAC이 안 열리던 문제(GripS #59)도 같이 고쳤어요.
  - 안드로이드는 같은 코드를 `shared`에서 불러와요. 컴파일과 무손실 테스트 24개가 통과했어요.
- **KO 가사 기능**: 데스크톱 플레이어(`desktopUi`)를 Griffin 최신 플레이어(`sharedUi`) 기준으로 다시 맞췄어요.
  - 원본 데스크톱 디자인 변경(오른쪽 열 레이아웃, 마우스 올림 효과, ⋯ 메뉴 위치)은 3-way 병합으로 유지했어요.
  - 가사 패널과 대기열은 Griffin 것을 그대로 써요.
  - 가사 아래 줄 버튼: 발음(한글 발음/Claude 발음/로마자), ふ 후리가나, 곡 해설, 번역(길게 누르면 다시 번역).
  - 설정 → 가사:
    - Claude AI: 번역 켜기, API 키(Windows DPAPI 암호화, 화면에 다시 보이지 않음), 모델(Haiku/Sonnet), 자동 번역, 곡 배경 웹 검색
    - 발음 버튼 방식, 후리가나 글자(히라가나/한글), 번역·발음 글자 크기
- **데스크톱에 없는 것**:
  - 폰 전용: 플로팅 가사, 잠금화면 가사, 블루투스 가사, 미리 번역(배치)
  - Claude 월 한도와 사용량 기록. 데스크톱에서는 쓴 만큼 Anthropic 계정에 바로 청구돼요.
- 테스트: `:desktopUi:jvmTest` 126개, `:desktopApp:test` 355개가 모두 통과했어요.

### 3-4. 배포 방식 (결정 필요)
- **릴리스**: Griffin-Desktop 릴리스에 `Griffin-<버전>-windows-x64-setup.exe`를 올리면, 데스크톱 업데이트 확인이 바로 알아봐요.
- **버전**: MSI 버전은 숫자 3자리여야 해요. `-Pbitchord.desktopBuild`로 마지막 자리를 받게 바꿔서, 시험 빌드는 `1.10.<실행 번호>`로 매번 올라가고 새 설치 파일이 이전 것을 덮어 설치해요. 정식 배포 때는 KO 빌드 번호를 넘기면 돼요.
- **코드 서명**: 서명이 없으면 Windows SmartScreen이 "알 수 없는 게시자" 경고를 띄워요. 개인 배포라면 경고를 감수하거나, 인증서(연 수십만 원)를 사야 해요.
- **시험판 (2026-12-05)**: 소유자 결정으로 빌드 #4를 [v1.10.1-desktop.4](https://github.com/Daechil/Griffin-Desktop/releases/tag/v1.10.1-desktop.4) Pre-release로 올렸어요.
  - Pre-release는 `/releases/latest`에 안 잡혀서 앱 업데이트 알림에 뜨지 않아요. 정식 배포(Latest)는 아직 결정 전이에요.
  - 포터블 zip이 빌드 폴더 경로째로 묶여 있어서 `Griffin/`이 맨 위가 되게 다시 묶어 올렸어요. 워크플로우도 고쳤어요.
- **Last.fm**: CI에 키를 넣지 않아서 시험 빌드에서는 Last.fm 스크로블이 꺼져 있어요. 정식 배포 때 GitHub Secrets로 넣을지 정해야 해요.

### 3-5. 저장소 (2026-12-05)
- 데스크톱은 [Daechil/Griffin-Desktop](https://github.com/Daechil/Griffin-Desktop)으로 따로 옮겼어요. Griffin 전체 코드와 기록을 같이 가져와서, `main`이 데스크톱이에요.
- Griffin의 작업 브랜치(`ko-1.10.1`, 12-05에 `ko-1.10`에서 이름을 바꿨어요)는 그대로예요. 안드로이드 빌드와 릴리스는 영향을 받지 않아요.
- Griffin의 새 기능은 `git merge griffin/ko-1.10.1`으로 가져와요. 방법은 CLAUDE.md에 적어 뒀어요.
- 이 저장소에는 Windows 시험 빌드 워크플로우만 있어요. 안드로이드 빌드·릴리스 워크플로우는 지웠어요.
- 데스크톱 업데이트 확인은 이 저장소의 Releases를 봐요.

### 3-6. 점검 (2026-12-05)
- **설치판 WebView 오류**: 원본의 실행 모듈 목록에 `jdk.xml.dom`이 빠져 있었어요.
  - 설치판에서 YouTube 로그인, PoToken, Canvas 웹 뷰가 페이지를 열면 `NoClassDefFoundError: org/w3c/dom/html/HTMLDocument`가 나요(서버에서 재현했어요).
  - 개발 실행(`run`)에서는 전체 JDK를 써서 안 보였어요.
  - 고쳤어요. jdeps가 권하는 `jdk.jfr`도 같이 넣었어요.
- **번역 언어 설정**: 데스크톱 설정의 "번역 언어"가 플레이어에 전달되지 않아서, 항상 Windows 언어로 번역됐어요(원본 때부터 있던 문제). 이제 설정값과 앱 언어를 따라요.
- **설정 검색**: 검색할 때 Claude·발음 묶음의 안내문이 혼자 남던 문제를 고쳤어요.
- **안 바꾼 것**: 플레이어 안의 문구(`desktopUi`)는 여전히 Windows 언어를 따라요(3-2).

### 3-7. 실제 실행 확인 (2026-12-05, 서버의 가상 화면)
- 앱을 한국어 환경으로 띄워서 홈·탐색·검색·앨범·설정·가사 패널을 눌러 봤어요. 오류로 멈추는 곳은 없었어요.
- **앱 언어가 시작할 때 적용 안 됨(원본 때부터 있던 문제)**: 켤 때마다 영어로 나오고, 설정에서 언어를 다시 골라야 바뀌었어요. 고쳤고 테스트도 넣었어요.
- 사이드바·하단 탭·검색창을 한국어로 바꿨어요. 홈 피드가 비어서 오면 로딩이 끝나지 않던 것도 "다시 시도"가 나오게 고쳤어요.
- 가사 패널의 번역·발음 버튼과 설정의 Claude·발음 묶음은 정상으로 보였어요.
- **확인 못 한 것**: 재생이요. YouTube가 서버 IP를 막아서 이 서버에서는 재생할 수 없었어요. 실제 PC에서 확인해야 해요(3-1).
- **남은 영어**: 코드에 영어로 직접 적힌 문구가 150~200개쯤 남아 있어요(검색 필터 탭, 일부 설정 항목, 오류 문구, 연동 창 등). 전부 바꿀지는 정해 주세요(§4).

## 4. 결정이 필요한 것
1. 시험 설치 파일을 PC에서 써 보고 방향(B)을 확정할지
2. Griffin의 `claude/desktop-upstream` 브랜치를 지울지(이제 Griffin-Desktop이 원본이에요)
3. 정식 배포 방식: Griffin-Desktop 릴리스, 버전 규칙, 코드 서명 여부
4. 데스크톱에서도 Claude 월 한도를 둘지(지금은 없음)
5. 남은 영어 문구(150~200개)를 전부 한국어로 바꿀지 (3-7)

## 5. 원본 BitChord 확인 (2026-12-05)
- 최신 릴리스는 그대로 v1.10.1(Hotfix, 11-28)이에요.
- 그 뒤 `main`에는 `SECURITY.md` 문서만 추가됐어요. 가져올 코드 변경은 없어요.
