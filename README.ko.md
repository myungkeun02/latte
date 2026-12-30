<div align="center">

<img src="./docs/assets/latte-corgi-icon.png" alt="Latte — Apple 네이티브 멀티 AI 코딩 오케스트레이션 스튜디오" width="140" />

# Latte

### Apple 네이티브 멀티 AI 코딩 오케스트레이션 스튜디오

**세션 하나에 작업만 던지세요 — Latte가 알아서 여러 AI 모델로 하위 세션을 나누고, 이종 모델 간 교차 코드 리뷰를 강제하며, 라이브 브라우저·iOS 시뮬레이터 QA까지 끝낸 뒤 Mac과 iPhone으로 보고합니다.**

[![CI](https://github.com/myungkeun02/latte/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/myungkeun02/latte/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/myungkeun02/latte?style=flat-square&color=111111&label=macOS%20%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C)](https://github.com/myungkeun02/latte/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Apple Platforms](https://img.shields.io/badge/Apple-macOS%20%7C%20iPadOS%20%7C%20iOS%2026.1%2B-111111.svg?style=flat-square&logo=apple)](./apple)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero Electron](https://img.shields.io/badge/UI-100%25%20Native%20SwiftUI-F05138.svg?style=flat-square&logo=swift&logoColor=white)](#-apple-네이티브-경험)

**[English](./README.md) · 한국어**

[주요 기능](#-왜-latte인가요) · [멀티모델 교차 검수 하네스](#-기본-내장-멀티모델-교차-검수-하네스) · [아키텍처](#-아키텍처) · [빠른 시작](#-빠른-시작) · [CLI 레퍼런스](#️-cli-레퍼런스) · [기여하기](./CONTRIBUTING.md)

</div>

---

## ✨ 왜 Latte인가요?

AI 코딩 환경은 금세 수십 개의 터미널 창, 서로 다른 벤더 CLI, 수동 git worktree, 검증되지 않은 에이전트 diff로 흩어집니다. **Latte**는 Electron 없이 100% 네이티브 SwiftUI와 로컬 데몬으로 이를 하나의 흐름으로 통합합니다.

> **프롬프트 하나만 입력하면 — 멀티모델 병렬 실행, 이종 모델 교차 검수, 시각적 QA까지 한 번에.**

| | Latte가 기본으로 제공하는 기능 |
|---|---|
| 🤖 **기본 내장 멀티모델 하네스** | 모든 루트 세션에 기본 ON. Mac에 실제 설치된 최신 CLI(`Claude`, `Codex`, `Antigravity`, `OpenCode`, `Gemini`)를 동적으로 탐색해 복합 작업을 **독립 git worktree 하위 세션**으로 자동 분배하고, 구현자와 **다른 회사 모델의 교차 검수**(`Anthropic` ↔ `OpenAI` ↔ `Google` / `DeepSeek`)를 자동으로 붙입니다. |
| ⚡ **Latte 통합 관제 타워** | 실행 중인 세션·열린 PR·CI 체크·토큰 한도를 통합 감시하고, 어떤 Diff·PR·세션에서도 `LatteAsk`로 즉시 맥락 질의가 가능하며 Apple 온디바이스 음성 입력을 지원합니다. |
| 🧪 **자율 브라우저 · iOS 시뮬레이터 QA** | 우측 패널의 **라이브 iOS 시뮬레이터**(`xcrun simctl`)와 **브라우저 프리뷰 + Design Mode**(`aside` CLI / Chromium QA)를 통해 에이전트가 직접 시뮬레이터를 부팅하고 스크린샷·DOM을 검증한 뒤 작업을 마무리합니다. |
| 🗂️ **익숙한 세션 중심 워크스페이스** | 하위 세션이 작업 중일 때 메인 세션만 상단 `작업 중`에 대표 표출하고 `>` 펼침으로 트리 구조를 확인하는 깔끔한 사이드바, 첨부·생성 이미지 인라인 미리보기, 내장 `FileViewer`, PTY 터미널, Diff 주석기를 제공합니다. |
| 📱 **Mac + iPhone 원격 관제 (Cloud Relay · Tailscale 선택)** | 설정에서 **Cloud Relay**(Tailscale 없이 QR 10초 연결) 또는 **Tailscale**(Tailnet HTTPS/IP 자동 감지 직접 연결) 중 원하는 방식을 선택해 Dynamic Island 실시간 현황과 잠금화면 권한 승인(`DEV_PERM` / `DEV_ASK`)을 지원합니다. |
| 🔄 **실시간 최신 모델 탐색 & 안전 CLI 업데이터** | 설치된 CLI의 최신 모델을 동적으로 끌어오고 `claude`, `codex`, `opencode`, `gemini`, `agy`, `aside`의 버전을 확인·업데이트합니다(`curl \| sh` 없이 allowlist `execFile`만 사용). |

---

## 🧠 기본 내장 멀티모델 교차 검수 하네스

프롬프트마다 수동으로 지시하지 않아도, Latte 런타임([`packages/core/src/dev-studio/harness.ts`](./packages/core/src/dev-studio/harness.ts))에 **자동 멀티모델 오케스트레이션 + 교차 검수 하네스**가 기본 ON으로 내장되어 있습니다(컴포저의 `자동 협업` 스위치로 세션별 1클릭 ON/OFF 가능):

```mermaid
flowchart LR
    Owner["사용자: 작업 1건 지시"] --> Coord["메인 코디네이터 세션"]
    Coord -->|"단순 질문 / 파일 1개 수정"| Direct["직접 즉시 처리"]
    Coord -->|"기능 구현 / 리팩터링 (orchestrate_plan)"| W1["워커 1 (독립 Worktree)\n예: Claude Opus · UI"]
    Coord -->|"병렬 작업"| W2["워커 2 (독립 Worktree)\n예: Codex / OpenCode · 백엔드"]
    W1 --> R1["이종 모델 교차 검수\n(구현자와 다른 회사 모델 필수)"]
    W2 --> R2["이종 모델 교차 검수\n(구현자와 다른 회사 모델 필수)"]
    R1 -->|"지적사항 → worker_send"| W1
    R2 -->|"지적사항 → worker_send"| W2
    R1 -->|"PASS + 브라우저 / 시뮬레이터 QA"| Synth["메인 세션\n최종 검증 및 통합 보고"]
    R2 -->|"PASS + 전체 테스트 통과"| Synth
```

- **설치된 최신 CLI 기반 동적 팀 추천**: `model-catalog.ts`로 실제 설치·인증된 최신 모델들을 파악해 서로 다른 모델 패밀리로 지휘자/UI/백엔드/교차검수 역할을 자동 배정합니다.
- **이종 모델 교차 검증 강제**: 구현 모델과 같은 회사 모델이 리뷰하는 것을 방지해 사각지대를 줄입니다(`collab.ts` 코드 레벨 강제 + `harness.ts` DAG 규칙 내장).
- **3회 서킷 브레이커 & 자동 집계 깨움**: 한도 대기(rate-limit)는 실패 횟수에 포함하지 않고 자동 재개하며, 모든 하위 작업이 끝나면 메인 세션을 한 번에 깨워 결과를 취합합니다.
- **표준화된 `ax` stdio MCP 도구 내장**: Claude, Codex, ACP CLI 모두 동일한 MCP 도구를 자동 주입받습니다.
  - 오케스트레이션: `orchestrate_plan`, `worker_status`, `worker_read`, `worker_send`, `propose_subsession`, `consult_agent`, `cleanup_children`, `wait_for_ci`
  - 시각·인터랙티브 QA: `browser_show`, `browser_qa` (`aside` / Chromium), `sim_status`, `sim_boot`, `sim_screenshot`, `sim_open_url`
  - 사용자 상호작용: `report_status`, `ask_owner`

---

## 🍎 Apple 네이티브 경험

**macOS, iPadOS, iOS 26.1+ (Liquid Glass)** 환경을 위해 100% **SwiftUI**로 제작했습니다.

- **세션 중심 통합 사이드바**: `+ 새 세션`, **Latte** 통합 관제 바로가기, `확인 필요` 뱃지, `작업 중` 메인 세션 Rollup(`>` 펼침 하위 세션 트리), 세션 검색, 하단 토큰 사용량 미니 바와 설정·CLI 업데이트·iPhone QR 연결을 한 화면에 담았습니다.
- **분할 워크스페이스**: 세션 대화 우측에 **Diff 주석기**, **브라우저 프리뷰 + Design Mode**(DOM/React Fiber 선택기), **라이브 iOS 시뮬레이터 패널**, **내장 SwiftTerm PTY 터미널**, **PR**, **GitHub/Linear 이슈**를 자유롭게 띄울 수 있습니다.
- **첨부·생성 이미지 인라인 미리보기 & 내장 FileViewer**: 사용자가 첨부한 이미지·파일과 에이전트가 생성한 이미지가 입력창과 대화 말풍선 안에 깔끔하게 렌더링되며, 클릭 시 내장 `ImageGalleryViewer` / `FileViewer`(코드·PDF·미디어·QuickLook)로 바로 열립니다.
- **깔끔한 토큰·한도 통계 모니터**: Claude, Codex, OpenCode, Antigravity의 5시간/7일 구독 한도, 소진 속도, 세션별 토큰·비용을 한눈에 확인하고 한도 도달 시 자동 대기·폴백을 지원합니다.

---

## 🏗️ 아키텍처

```mermaid
flowchart TB
    subgraph Apple["Apple 네이티브 앱 (SwiftUI · macOS / iPadOS / iOS 26.1+)"]
        Shell["세션 중심 사이드바 · Latte 관제 · 사용량 & CLI 업데이터"]
        Workspace["개발 세션 · Diff 주석기 · 브라우저 프리뷰 · 라이브 iOS 시뮬레이터 · PTY"]
    end

    subgraph Cloud["services/relay-push (선택형 자체 호스팅 Relay & APNs Push)"]
        Relay["*.relay.<domain> 서브도메인 라우터 + 멀티플렉싱 터널"]
        Push["중앙 APNs HTTP/2 푸시 (알림 + Dynamic Island)"]
    end

    subgraph Daemon["packages/daemon (Zero-Postgres 로컬 Mac/Linux 데몬)"]
        Core["packages/core — 하네스 · AgentPool · 정책 · 오케스트레이션 · 시뮬레이터 · 브라우저 QA"]
        Latte["packages/latte — 개발 전용 Latte (node:sqlite + 14 Dev Tools + 프로액티브)"]
        Updater["CLI 버전 체커 & 안전 Allowlist 업데이터 + 실시간 모델 카탈로그"]
        PTY["WebSocket PTY (/m/v1/app/dev/pty) + 로컬 프리뷰 프록시"]
    end

    Apple <-->|"HTTPS / SSE / WSS PTY\n(로컬, LAN 또는 Cloud Relay)"| Relay
    Relay <==>|"아웃바운드 상시 TLS 터널"| Daemon
    Daemon -->|"POST /v1/push/send"| Push
    Push -->|"APNs 알림 & Dynamic Island"| Apple
    Daemon <--> Core
    Daemon <--> Latte
    Daemon <--> Updater
    Daemon <--> PTY
```

### 모노레포 구성

| 경로 | 패키지 | 역할 |
|---|---|---|
| [`packages/core`](./packages/core) | `@ax-devstudio/core` | Zero-DB 멀티 AI 엔진: 실시간 모델 카탈로그, 멀티모델 교차검수 하네스, 상시 `AgentPool`, Auto-Mode 안전 정책, `CollabRunner`, `OrchestrationDesk`, `FanoutDesk`, `simulator.ts` (`simctl`), `browser-qa.ts` (`aside`/Chromium), `DevHub`, stdio `ax` MCP 서버 |
| [`packages/latte`](./packages/latte) | `@ax-devstudio/latte` | Zero-Postgres 개발 전용 관제 타워 (`node:sqlite`, Act-First 플래너, 14개 개발 도구, 프로액티브 브리핑, 인라인 `LatteAsk` HTTP/SSE) |
| [`packages/daemon`](./packages/daemon) | `@ax-devstudio/daemon` | 독립 HTTP/SSE/PTY 데몬, QR 페어링, Relay 터널 클라이언트, Push/Live Activity 모니터, 안전 CLI 업데이터, `ax-devstudio` CLI |
| [`services/relay-push`](./services/relay-push) | `@ax-devstudio/relay-push` | 프라이버시 우선 Cloud Relay(머신별 서브도메인 격리, 제로 버퍼링 SSE, 잠금 가드) + APNs HTTP/2 푸시 서버 (`Dockerfile`, `docker-compose.yml`, `Caddyfile.example`, `fly.toml.example`) |
| [`apple`](./apple) | `Latte` + `StudioCore` | macOS / iPadOS / iOS / Widgets 네이티브 SwiftUI 앱 (XcodeGen + Swift Package) |

---

## ⚖️ 기존 도구(Orca 등)와의 차이

| 비교 | **Latte** | **Orca / Electron 기반 에이전트 IDE** |
|---|---|---|
| **앱 아키텍처** | **100% 네이티브 SwiftUI** (macOS / iPadOS / iOS 26.1+, Liquid Glass, Dynamic Island, 위젯) | Electron + React + xterm.js (Mac/Win/Linux 크로스플랫폼) |
| **기본 워크플로우** | **멀티모델 자동 오케스트레이션 + 이종 모델 교차 검수 기본 ON** — 작업 1건만 던지면 알아서 분배·검수 | 사용자가 여러 터미널·워크트리를 직접 관리 |
| **시각적 QA** | **우측 라이브 iOS 시뮬레이터 + 브라우저/Design Mode** + 에이전트 MCP 도구(`sim_*`, `browser_qa`) | PR / CI 상태 모니터링 중심 |
| **원격 연결** | **Cloud Relay · Tailscale 듀얼 선택** + 네이티브 iOS 잠금화면 승인 & Dynamic Island | 웹/Expo 컴패니언 |
| **실전 운영** | **개발 전용 관제 AI**, 5h/7d 구독 한도 자동 대기·폴백, **CLI 안전 자동 업데이터** | 기본 상태 추적 |

---

## 🚀 빠른 시작

### 방법 A: macOS 원라인 설치 (Apple Silicon · Xcode 불필요)

**macOS 26.1+** 및 **Node.js 22.13+** (`brew install node`) 환경에서 한 줄로 설치합니다:

```bash
curl -fsSL https://raw.githubusercontent.com/myungkeun02/latte/main/scripts/install.sh | bash
```

설치 스크립트는 릴리즈 아카이브의 SHA-256 체크섬(`shasum -a 256 -c`)을 검증하고 `/Applications`(권한이 없으면 `~/Applications`)에 설치하며, `LATTE_VERSION=v0.1.0`으로 특정 버전을 지정할 수 있습니다. 또는 [GitHub Releases](https://github.com/myungkeun02/latte/releases/latest)에서 `Latte-v0.1.0-macOS-arm64.zip`(또는 `.dmg`)을 직접 받아 `/Applications`로 옮겨 실행하세요.

### 방법 B: 소스에서 직접 빌드

### 사전 요구사항
- **Node.js 22.13+** (플래그 없는 `node:sqlite`를 위해 Node 24 LTS 권장) 및 **pnpm**
- 지원하는 공식 코딩 CLI 1개 이상 (`claude`, `codex`, `agy`, `opencode`, `gemini`, 선택적으로 `aside`)
- Apple 네이티브 앱 빌드 시: **macOS 26.1+ / Xcode 26+** 및 [`xcodegen`](https://github.com/yonaskolb/XcodeGen)

### 1. 백엔드 클론, 빌드 및 테스트

```bash
git clone https://github.com/myungkeun02/latte.git
cd latte
pnpm install
pnpm build
pnpm test
```

### 2. macOS 네이티브 앱 (`Latte.app`) 빌드 및 설치

```bash
# 로컬 데몬 런처가 번들된 Release Latte.app 빌드 후 /Applications/Latte.app 설치
apple/scripts/mac-install.sh
open /Applications/Latte.app
```

첫 실행 시 **Latte**가 번들된 로컬 데몬을 자동으로 띄워 `127.0.0.1`에 연결하고, 설치된 AI CLI와 최신 모델을 탐색한 뒤 단일 화면 온보딩으로 바로 시작할 수 있습니다.

### 3. iPhone / iPad 연결 (선택)

- **같은 Wi-Fi / LAN**: 사이드바 하단의 QR 아이콘(`⇧⌘P`)을 눌러 iOS 앱으로 스캔하세요.
- **외부 네트워크 (자체 호스팅 Cloud Relay)**: [`services/relay-push/README.md`](./services/relay-push/README.md)에서 Docker Compose + Caddy / Fly.io 원커맨드 배포 방법을 확인할 수 있습니다.

```bash
# 1. Relay 서버 실행 또는 배포
pnpm --filter @ax-devstudio/relay-push dev

# 2. 내 Mac 등록 (~/.ax-devstudio/relay.json, 권한 0600 저장)
node packages/daemon/dist/cli.js relay register --relay https://relay.example.com --token "$AX_RELAY_REG_TOKEN"

# 3. Relay에 연결해 데몬 실행
node packages/daemon/dist/cli.js serve --relay https://relay.example.com
```

---

## 🛠️ CLI 레퍼런스

```bash
# 설치된 AI CLI, 버전, Node 런타임 및 워크스페이스 상태 점검
node packages/daemon/dist/cli.js doctor

# 저장소에 .latte/ 생성: 에이전트 공용 판단 원칙 + PR 전 게이트 설정 (--name, --force, --json)
node packages/daemon/dist/cli.js init path/to/repo

# 로컬 데몬 시작 (HTTP + SSE + Latte + PTY + 시뮬레이터/브라우저 QA)
node packages/daemon/dist/cli.js serve

# iPhone / iPad / Mac 페어링용 6자리 QR 코드 생성
node packages/daemon/dist/cli.js pair

# claude, codex, opencode, gemini, agy, aside 현재/최신 버전 확인
node packages/daemon/dist/cli.js cli status

# 업데이트가 필요한 CLI 안전 업그레이드 (+ 모델 카탈로그 즉시 갱신)
node packages/daemon/dist/cli.js cli update all
```

---

## 🔒 보안 및 프라이버시

- **로컬 우선 · 텔레메트리 없음**: 소스 코드, 세션 대화록, 자격 증명은 모두 내 컴퓨터(`~/.ax-devstudio/`)에만 남습니다.
- **`--dangerously-*` 우회 금지**: 공식 CLI를 공통 안전 정책 엔진 아래에서 실행해 워크스페이스 내부의 일상 작업만 자동 허용하고, 파괴적·외부 전송·비밀 정보 작업은 사용자 승인 카드로 올립니다.
- **`curl | sh` 업데이터 금지**: 모든 CLI 업데이트, 시뮬레이터 제어(`xcrun simctl`), 브라우저 QA 실행은 셸 보간 없는 엄격한 allowlist `execFile` 인자만 사용합니다.
- **자동 시크릿 마스킹**: API 키, 토큰, 프라이빗 키, URL 자격 증명을 로그·대화록·지침 화면에서 자동 마스킹합니다.
- **프라이버시 중심 Relay**: `services/relay-push`는 요청/응답 본문, `Authorization` 헤더, 쿠키, 푸시 토큰을 일절 기록하지 않습니다.

---

## 🤝 기여하기

버그 제보, UI 개선, 새로운 ACP/CLI 프로바이더 어댑터 기여를 환영합니다! PR을 열기 전에 [`CONTRIBUTING.md`](./CONTRIBUTING.md)를 참고해 주세요.

## 📄 라이선스

[MIT License](./LICENSE)로 배포됩니다.
