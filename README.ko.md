<div align="center">

<img src="./docs/assets/latte-corgi-icon.png" alt="Latte — Apple 네이티브 멀티 AI 코딩 오케스트레이션 스튜디오" width="140" />

# Latte

### Apple 네이티브 멀티 AI 코딩 오케스트레이션 스튜디오

**세션 하나에 작업만 던지세요. Latte가 여러 AI 모델로 하위 세션을 나누고, 다른 회사 모델이 작성자를 모르는 채로 결과를 검수하고, 라이브 브라우저·iOS 시뮬레이터 QA까지 끝낸 뒤 Mac과 iPhone으로 보고합니다.**

[![CI](https://github.com/myungkeun02/latte/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/myungkeun02/latte/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/myungkeun02/latte?style=flat-square&color=111111&label=macOS%20%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C)](https://github.com/myungkeun02/latte/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Apple Platforms](https://img.shields.io/badge/Apple-macOS%20%7C%20iPadOS%20%7C%20iOS%2026.1%2B-111111.svg?style=flat-square&logo=apple)](./apple)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero Electron](https://img.shields.io/badge/UI-100%25%20Native%20SwiftUI-F05138.svg?style=flat-square&logo=swift&logoColor=white)](#-apple-네이티브-경험)

**[English](./README.md) · 한국어**

[주요 기능](#-왜-latte인가요) · [교차 검수 하네스](#-기본-내장-멀티모델-교차-검수-하네스) · [아키텍처](#%EF%B8%8F-아키텍처) · [빠른 시작](#-빠른-시작) · [CLI 레퍼런스](#%EF%B8%8F-cli-레퍼런스) · [기여하기](./CONTRIBUTING.md)

</div>

---

## ✨ 왜 Latte인가요?

AI 코딩 환경은 금세 수십 개의 터미널 창, 서로 다른 벤더 CLI, 수동 git worktree, 검증되지 않은 에이전트 diff로 흩어집니다. **Latte**는 Electron 없이 100% 네이티브 SwiftUI와 로컬 데몬으로 이를 하나의 흐름으로 통합합니다.

> **프롬프트 하나만 입력하면 — 멀티모델 병렬 실행, 이종 모델 교차 검수, 시각적 QA까지 한 번에.**

| | Latte가 기본으로 제공하는 기능 |
|---|---|
| 🤖 **기본 내장 멀티모델 하네스** | 루트 세션에 기본 ON. **Mac에 설치된 AI CLI**(`Claude`, `Codex`, `Antigravity`, `OpenCode`, `Gemini`)를 찾아 복합 작업을 **독립 git worktree 하위 세션**으로 나누고, **다른 회사 모델의 블라인드 교차 검수**(`Anthropic` ↔ `OpenAI` ↔ `Google` / `DeepSeek`)를 붙입니다. 검수는 최대 2회이고, 그래도 통과하지 못하면 사용자에게 묻습니다. |
| 📐 **저장소별 판단 기준 `.latte/`** | `latte init`이 짧은 원칙 문서 3개와 게이트 설정을 만들어 줍니다. 명세 작성자와 검수자는 같은 원칙을 프롬프트로 받으며, 총량은 8KB로 제한됩니다. |
| ⚡ **Latte 통합 관제 타워** | 실행 중인 세션·열린 PR·CI 체크·토큰 한도를 통합 감시하고, 어떤 Diff·PR·세션에서도 `LatteAsk`로 즉시 맥락 질의가 가능하며 Apple 온디바이스 음성 입력을 지원합니다. |
| 🧪 **자율 브라우저 · iOS 시뮬레이터 QA** | 우측 패널의 **라이브 iOS 시뮬레이터**(`xcrun simctl`)와 **브라우저 프리뷰 + Design Mode**(`aside` CLI / Chromium QA)를 통해 에이전트가 직접 시뮬레이터를 부팅하고 스크린샷·DOM을 검증한 뒤 작업을 마무리합니다. |
| 🗂️ **익숙한 세션 중심 워크스페이스** | 하위 세션이 작업 중일 때 메인 세션만 상단 `작업 중`에 대표 표출하고 `>` 펼침으로 트리 구조를 확인하는 깔끔한 사이드바, 첨부·생성 이미지 인라인 미리보기, 내장 `FileViewer`, PTY 터미널, Diff 주석기를 제공합니다. |
| 📱 **Mac + iPhone 원격 관제 (Cloud Relay · Tailscale 선택)** | 설정에서 **Cloud Relay**(Tailscale 없이 QR로 연결) 또는 **Tailscale**(Tailnet HTTPS/IP 자동 감지 직접 연결) 중 원하는 방식을 선택해 Dynamic Island 실시간 현황과 잠금화면 권한 승인(`DEV_PERM` / `DEV_ASK`)을 지원합니다. |
| 🔄 **실시간 최신 모델 탐색 & 안전 CLI 업데이터** | 설치된 CLI의 최신 모델을 동적으로 끌어오고 `claude`, `codex`, `opencode`, `gemini`, `agy`, `aside`의 버전을 확인합니다. 자체 앱으로 업데이트되는 `agy`를 뺀 나머지는 `curl \| sh` 없이 allowlist `execFile`로 업데이트합니다. |

---

## 🧠 기본 내장 멀티모델 교차 검수 하네스

**Latte**는 오케스트레이션과 검수 규칙을 런타임([`harness.ts`](./packages/core/src/dev-studio/harness.ts), [`orchestration.ts`](./packages/core/src/dev-studio/orchestration.ts))에 내장하고, 코디네이터를 맡을 수 있는 모델로 연 루트 세션에 **기본 ON**으로 적용합니다. 코디네이터가 작업을 계획하고 검수 작업을 붙이면, 런타임이 쓸 수 있는 다른 회사 모델이 있으면 검수를 그쪽으로 옮기고, 작성자를 가리고, 회차를 셉니다. 컴포저의 `자동 멀티모델 협업` 스위치로 세션마다 한 번에 끌 수 있습니다.

```mermaid
flowchart TB
    Owner["사용자: 작업 1건"] --> Coord["코디네이터 세션"]
    Coord -->|"질문 또는 파일 1개 수정"| Direct["직접 답변·수정"]
    Coord -->|"orchestrate_plan"| Spec
    Docs[".latte/ 원칙 문서<br/>latte init, 총 8KB 상한"] -.-> Spec
    Docs -.-> Review

    subgraph Runtime["orchestrate_plan 실행"]
        Spec["formalize (선택)<br/>읽기 전용 명세"] --> Impl["implement<br/>독립 git worktree"]
        Spec --> Perf["perf<br/>ABBA 벤치마크"]
        Impl --> Review["review: 다른 회사 모델, 블라인드<br/>SPEC_VERDICT + QUALITY_VERDICT"]
        Perf -->|"검수 필수"| Review
    end

    Review -->|"BLOCK (repro 첨부)"| Coord
    Coord -->|"worker_send: 수정 요청"| Impl
    Review -->|"2회 후에도 미해결"| Ask["ask_owner: 사용자가 결정"]
    Review -->|"PASS면 회차 초기화"| Synth["코디네이터<br/>최종 테스트, 브라우저 / 시뮬레이터 QA, 보고"]

    subgraph CoreApi["@ax-devstudio/core API (선택, 직접 호출)"]
        Evidence["worker-result<br/>증거 교차 확인"] --> Gates["shift-left-gates + pre-pr-gates"]
        Gates --> Lander["LanderQueue<br/>SHA가 일치하는 PASS PR 최대 3개"]
        Lander --> Merge["PR squash 병합<br/>main 직접 push 없음"]
        Compare["FanoutDesk.blindCompare<br/>Variant A / B"]
        Eval["skill-eval<br/>keep / cut / investigate"]
    end

    Synth -.-> Evidence
```

> *orchestrate_plan 실행*은 별도 설정 없이 동작합니다. Shift-Left 게이트는 `latte check`로 실행하거나 *core API*를 스크립트와 CI에 연결해 쓸 수 있습니다. `.latte/`, `latte init`, 새 역할, 블라인드 검수는 `v0.2.0` 이후 `main`에 들어갔습니다. 지금 쓰려면 [소스에서 빌드](#방법-b-소스에서-직접-빌드)하세요.

### 저장소별 판단 기준: `.latte/`와 `latte init`

**기계적인 규칙은 코드·타입·테스트가 강제하고, `.latte/`에는 짧고 오래가는 판단 기준만 둡니다.** `latte init`은 파일 4개를 만들며, 이 저장소도 같은 파일을 씁니다.

| 파일 | 내용 |
|---|---|
| [`.latte/design-principles.md`](./.latte/design-principles.md) | 불변식, 기본 선택, 변경 크기, 검수 규칙 (최대 3KB) |
| [`.latte/project-goals.md`](./.latte/project-goals.md) | 우선순위, 하지 않을 일, "완료"의 기준 (최대 3KB) |
| [`.latte/empirical-research.md`](./.latte/empirical-research.md) | 주장·버그·성능을 검증하는 방법 (최대 2KB) |
| [`.latte/gates.json`](./.latte/gates.json) | Shift-Left 게이트가 기계적으로 검사하는 규칙 |

문서 3개는 `orchestrate_plan` 실행의 `formalize`·`review` 작업 프롬프트에 들어갑니다. 로더는 총량을 8KB로 제한하고, 심볼릭 링크와 저장소 밖 경로를 거부하며, 시크릿을 먼저 가린 뒤 자릅니다. `latte init`은 `--force`를 주지 않으면 기존 파일을 그대로 둡니다.

`latte check [dir]`은 원칙 문서의 용량 상한과 게이트 설정을 검증하고 JS/TS 소스를 검사합니다. 기본 경로는 현재 디렉터리입니다. Git 저장소에서는 추적 중인 소스와 무시 목록에 없는 미추적 소스를 검사합니다. `--changed [baseRef]`를 쓰면 기준 커밋(기본값 `HEAD`)과 비교해 추적 중인 파일의 변경분만 검사하며 보호 경로와 추가된 줄의 시크릿도 확인합니다. 새 파일은 먼저 `git add`로 등록하세요. 성공하면 종료 코드 0, 오류가 있으면 1을 반환합니다. `--strict`를 쓰면 경고도 실패로 처리합니다.

외부 사전 검사 도구는 `.latte/gates.json`의 `preflight.waivers`에 예외를 저장할 수 있습니다. 각 항목에는 `{"rule":"assets","path":"App/Icons","reason":"빌드 시 자동 생성"}`처럼 규칙 이름, 저장소 상대 경로, 사유가 필요합니다. 이 예외는 Latte 내장 게이트에 영향을 주지 않습니다. 검사 중에 `verify.commands`는 실행하지 않습니다.

### 워커 역할

`orchestrate_plan`의 각 작업은 역할을 하나씩 맡습니다.

| 역할 | 계약 |
|---|---|
| `formalize` | 읽기 전용 브리프. 요청을 명세, 번호가 붙은 완료 조건, 하지 않을 일, 테스트 계약으로 정리합니다. |
| `implement` | 기본 역할. 변경을 구현하고(기본은 독립 git worktree) 무엇을 검증했는지 보고합니다. |
| `perf` | 먼저 측정하고, 두 버전을 ABBA 순서로 번갈아 비교하며, 측정된 개선이 없으면 되돌립니다. 다른 회사 모델의 검수 작업이 `perf` 작업에 의존하지 않으면 계획 자체가 거부됩니다. |
| `review` | 두 축을 따로 판정합니다. `SPEC_VERDICT`(브리프를 충족하는가)와 `QUALITY_VERDICT`(버그·보안·테스트) 중 하나라도 실패하면 막습니다. |

### 다른 회사 모델의 블라인드 교차 검수

- **다른 회사 모델**: 검수 작업이 자신이 의존하는 구현 작업과 같은 모델 계열이면, 쓸 수 있는 적합한 다른 계열이 있을 때 그쪽으로 옮깁니다. 한 회사 모델만 쓸 수 있으면 코디네이터에게 독립 검토를 받거나 직접 검증하라고 지시합니다.
- **기본이 블라인드** (`blindReview: true`): 구현자의 보고에서 모델·회사 이름, 세션 ID, worktree 경로, 공동 작성자 표기를 지웁니다. 제목과 슬러그에서는 모델 이름을 빼고, 모델 이름이 든 브랜치명은 전달하지 않습니다. 작업 브리프에서는 작성자 표시, 세션 ID, worktree 경로, 커밋 트레일러만 지우므로 모델을 언급하는 요구사항은 그대로 읽힙니다. 파일 이름과 PR 링크는 남기 때문에, 검수자가 작성자를 직접 찾아보는 것까지 막지는 못합니다.
- **입증된 지적만 차단**: 검수자는 `repro:`가 있을 때만 차단하고 나머지는 막지 않는 참고 의견으로 적으라는 지시를 받습니다. 이는 프롬프트 계약이며, 런타임은 판정만 보고 repro 자체를 검사하지는 않습니다.
- **최대 2회** (`maxReviewRounds`, 1–10): 한 코디네이터 세션 안에서 회차를 기능 또는 PR 단위로 세고, `PASS`가 나오면 초기화됩니다. `PASS` 없이 상한에 닿으면 추가 검수를 막고, 코디네이터가 사용자에게 결정을 요청하도록 지시합니다.

### Core API: 게이트, 병합 큐, 평가

아래 모듈은 [`@ax-devstudio/core`](./packages/core/src/index.ts)에서 export합니다.

| 모듈 | 하는 일 |
|---|---|
| [`worker-result.ts`](./packages/core/src/dev-studio/worker-result.ts) | `EVIDENCE:`에 적힌 명령을 실제로 완료된 도구 호출과 대조합니다. 결과는 `verified`, `stale`(검증 뒤에 파일을 수정함), `claimed`(뒷받침하는 실행이 없음) 등입니다. `assessCompletionPatch`는 수정도 diff도 없이 "완료"라고 한 작업을 `empty_patch`로 표시합니다. |
| [`pre-pr-gates.ts`](./packages/core/src/dev-studio/pre-pr-gates.ts) | 추가된 줄의 시크릿, CI 실패, 다른 회사 모델의 검수 누락을 막고, 필수로 설정한 경우 UI 전후 증거 누락도 막습니다(또는 사용자 승인으로 넘깁니다). 보호 경로는 승인 대상으로 표시합니다. |
| [`shift-left-gates.ts`](./packages/core/src/dev-studio/shift-left-gates.ts) | PR을 만들기 전에 `.latte/gates.json` 규칙을 검사합니다. 재현이 먼저인 버그 수정을 위해, `verifyBugfixBaselineFailure`는 테스트가 `HEAD`에서 통과하고 베이스에서 실패할 때만 `ok`를 반환합니다. 타임아웃, 오류, 파일 누락은 모두 실패로 처리합니다(fail-closed). |
| [`lander.ts`](./packages/core/src/dev-studio/lander.ts) | `LanderQueue`는 단일 작성자 병합 큐입니다(한 프로세스 안에서 저장소 단위). 정확히 같은 head SHA로 검수를 통과한 PR만 받아 최대 3개를 임시 worktree에 squash하고(자체 병합 커밋에는 로컬 훅을 끔), 전달받은 `verify`를 실행하며, 실패한 묶음은 `O(log N)` 깊이로 이분합니다. 병합은 전달받은 `mergePr` squash 콜백으로만 하고 `main`에 직접 push하지 않습니다. |
| [`fanout.ts`](./packages/core/src/dev-studio/fanout.ts) | `FanoutDesk.blindCompare`는 팬아웃 결과의 순서를 섞고 `Variant A`, `Variant B`처럼 이름을 바꿉니다. 코드 줄에서는 구체적인 모델 ID와 각 결과물의 세션·브랜치·경로 이름만 가리므로 `cursor` 같은 일반 식별자는 그대로 남습니다. 원래 이름과의 대응표는 따로 반환합니다. |
| [`skill-eval.ts`](./packages/core/src/dev-studio/skill-eval.ts) | 같은 케이스를 프롬프트 규칙이 있을 때와 없을 때 각각 돌려 `keep`, `cut`(효과 없이 프롬프트만 길어짐), `investigate` 중 하나를 권합니다. |

### 그 밖의 내장 기능

- **동적 팀 추천**: [`model-catalog.ts`](./packages/core/src/dev-studio/model-catalog.ts)가 지원되는 CLI에서는 모델 목록을 직접 읽고 그 외에는 내장 목록을 씁니다. 이를 바탕으로 [`harness.ts`](./packages/core/src/dev-studio/harness.ts)가 코디네이터·UI·백엔드·검수 모델을 여러 회사에서 골라 추천합니다.
- **3회 서킷 브레이커 & 자동 깨움**: 실패한 워커는 최대 3번까지 시도하고, 한도 대기는 실패로 세지 않습니다. 모든 작업이 끝나면 메인 세션을 한 번만 깨워 종합 보고를 전달합니다.
- **`ax` MCP 서버**: 일반 세션(계획·읽기 전용 제외)의 에이전트는 Claude, Codex, ACP CLI 어디서나 같은 stdio 도구를 받습니다.
  - 오케스트레이션: `orchestrate_plan`, `worker_status`, `worker_read`, `worker_send`, `propose_subsession`, `consult_agent`, `cleanup_children`, `wait_for_ci`
  - 시각·인터랙티브 QA: `browser_show`, `browser_qa` (`aside` / Chromium), `sim_status`, `sim_boot`, `sim_launch`, `sim_screenshot`, `sim_open_url`
  - 미디어: `generate_image`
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
        Relay["*.relay.example.com 서브도메인 라우터 + 멀티플렉싱 터널"]
        Push["중앙 APNs HTTP/2 푸시 (알림 + Dynamic Island)"]
    end

    subgraph Daemon["packages/daemon (Zero-Postgres 로컬 Mac/Linux 데몬)"]
        Core["packages/core — 하네스 · 역할 & 블라인드 검수 · .latte/ 원칙 · 게이트 & Lander API · AgentPool · 정책 · 시뮬레이터 · 브라우저 QA"]
        Latte["packages/latte — 개발 전용 Latte (node:sqlite + 도구 18개 + 프로액티브)"]
        Updater["CLI 버전 체커 & 안전 Allowlist 업데이터 + 실시간 모델 카탈로그"]
        PTY["WebSocket PTY (/m/v1/app/dev/pty) + 로컬 프리뷰 프록시"]
    end

    Apple <-->|"HTTPS / SSE / WSS PTY\n(로컬, Tailscale 또는 Cloud Relay)"| Relay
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
| [`packages/core`](./packages/core) | `@ax-devstudio/core` | 외부 DB가 필요 없는 멀티 AI 엔진: 실시간 모델 카탈로그, 교차 검수 하네스(`harness.ts`, `orchestration.ts`, `blind-review.ts`, `worker-result.ts`), `.latte/` 로더와 생성기(`latte-principles.ts`, `latte-init.ts`), 게이트(`pre-pr-gates.ts`, `shift-left-gates.ts`), 병합 큐(`lander.ts`), `skill-eval.ts`, 상시 `AgentPool`, Auto-Mode 안전 정책, `CollabRunner`, `FanoutDesk`, `simulator.ts` (`simctl`), `browser-qa.ts` (`aside`/Chromium), `DevHub`, stdio `ax` MCP 서버 |
| [`packages/latte`](./packages/latte) | `@ax-devstudio/latte` | Zero-Postgres 개발 전용 관제 타워 (`node:sqlite`, Act-First 플래너, 내장 도구 18개, 프로액티브 브리핑, 인라인 `LatteAsk`, HTTP/SSE API) |
| [`packages/daemon`](./packages/daemon) | `@ax-devstudio/daemon` | 독립 HTTP/SSE/PTY 데몬, QR 페어링, Relay 터널 클라이언트, Push/Live Activity 모니터, 안전 CLI 업데이터, CLI(같은 실행 파일을 `latte`와 `ax-devstudio` 두 이름으로 제공) |
| [`services/relay-push`](./services/relay-push) | `@ax-devstudio/relay-push` | 프라이버시 우선 Cloud Relay(머신별 서브도메인 격리, 제로 버퍼링 SSE, 잠금 가드) + APNs HTTP/2 푸시 서버 (`Dockerfile`, `docker-compose.yml`, `Caddyfile.example`, `fly.toml.example`) |
| [`.latte`](./.latte) | 해당 없음 | 이 저장소가 쓰는 원칙 문서와 게이트 설정(`latte init`이 만드는 형식) |
| [`apple`](./apple) | `Latte` (`AXDevStudio`) + `StudioCore` | macOS / iPadOS / iOS / Widgets 네이티브 SwiftUI 앱 (XcodeGen + Swift Package) |

---

## ⚖️ 기존 도구(Orca 등)와의 차이

| 비교 | **Latte** | **[Orca](https://github.com/stablyai/orca)** |
|---|---|---|
| **앱 아키텍처** | **네이티브 SwiftUI, Electron 없음** (macOS / iPadOS / iOS 26.1+, Liquid Glass, Dynamic Island, 위젯) | macOS·Windows·Linux용 Electron 데스크톱 앱 + iOS·Android 앱 |
| **기본 워크플로우** | **자동 오케스트레이션 기본 ON**: 작업 1건을 여러 회사 모델에 분배(기본은 git worktree) | 에이전트 하나가 작업을 나눠 각자의 워크스페이스에서 워커 에이전트를 실행 |
| **저장소별 판단 기준** | **`.latte/` + `latte init`**: 명세 작성자와 검수자가 공유하는 원칙 문서 3개, 8KB 상한 | 봇이 `SOUL.md`, `MEMORY.md`를 일반 Markdown으로 보관 |
| **검수** | **다른 회사 모델의 블라인드 교차 검수**: 2축 판정, repro가 있을 때만 차단하도록 지시, 최대 2회 후 사용자가 결정 | diff 줄에 메모를 달아 에이전트에게 피드백 전달 |
| **게이트와 병합** | **Shift-Left 게이트와 `Lander` 병합 큐**: 직접 연결해 쓰는 core API | 실패한 체크와 PR 코멘트를 에이전트에게 보내 수정 |
| **시각적 QA** | 라이브 iOS 시뮬레이터 + 브라우저 / Design Mode, 에이전트 MCP 도구(`sim_*`, `browser_qa`) | iOS 시뮬레이터 / Android 에뮬레이터 + 브라우저 Design Mode |
| **원격 연결** | 자체 호스팅 Cloud Relay 또는 Tailscale, 네이티브 iOS 앱의 잠금화면 승인 & Dynamic Island | 원격 서버, SSH 호스트, 클라우드 VM + iOS·Android 앱 |

<sub>Orca 열은 2026년 12월 기준 공개 README를 요약한 것입니다. 두 프로젝트 모두 빠르게 바뀌므로 최신 기능은 Orca 저장소에서 확인하세요.</sub>

---

## 🚀 빠른 시작

### 방법 A: macOS 원라인 설치 (Apple Silicon · Xcode 불필요)

**macOS 26.1+** 및 **Node.js 22.13+** (`brew install node`) 환경에서 한 줄로 설치합니다:

```bash
curl -fsSL https://raw.githubusercontent.com/myungkeun02/latte/main/scripts/install.sh | bash
```

설치 스크립트는 릴리즈 아카이브의 SHA-256 체크섬(`shasum -a 256 -c`)을 검증하고 `/Applications`(권한이 없으면 `~/Applications`)에 설치하며, `LATTE_VERSION=v0.2.0`으로 특정 버전을 지정할 수 있습니다. 또는 [GitHub Releases](https://github.com/myungkeun02/latte/releases/latest)에서 `Latte-v0.2.0-macOS-arm64.zip`(또는 `.dmg`)을 직접 받아 `/Applications`로 옮겨 실행하세요.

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
pnpm build       # 먼저 실행: 다른 패키지가 @ax-devstudio/core의 dist/에서 타입을 읽습니다
pnpm typecheck
pnpm test
```

### 2. macOS 네이티브 앱 (`Latte.app`) 빌드 및 설치

```bash
# Release Latte.app을 빌드해 /Applications에 설치합니다.
# 체크아웃을 지우지 마세요. 이 빌드의 데몬 런처는 체크아웃의 packages/daemon/dist를 실행합니다.
apple/scripts/mac-install.sh
open /Applications/Latte.app
```

첫 실행 시 **Latte**가 로컬 데몬을 자동으로 띄워 `127.0.0.1`에 연결하고, 설치된 AI CLI와 최신 모델을 탐색한 뒤 단일 화면 온보딩으로 바로 시작할 수 있습니다.

### 3. iPhone / iPad 연결 (선택)

데몬은 기본적으로 `127.0.0.1`에서만 연결을 받으므로 휴대폰은 아래 둘 중 하나로 연결해야 합니다. 설정에서 방식을 고른 뒤 사이드바 하단의 QR 아이콘(`⇧⌘P`)을 눌러 iOS 앱으로 스캔하세요.

- **Tailscale**: `tailscale serve --bg http://127.0.0.1:47620`으로 데몬을 내 tailnet에 노출합니다.
- **자체 호스팅 Cloud Relay**: [`services/relay-push/README.md`](./services/relay-push/README.md)를 따라 Docker Compose + Caddy 또는 Fly.io로 Relay를 배포한 뒤 Mac을 연결합니다.

```bash
# 1. 내 Mac 등록 (~/.ax-devstudio/relay.json, 권한 0600 저장)
node packages/daemon/dist/cli.js relay register --relay https://relay.example.com --token "$AX_RELAY_REG_TOKEN"

# 2. Relay에 연결해 데몬 실행 (앱이 띄운 데몬이 같은 포트를 쓰므로 먼저 중지)
node packages/daemon/dist/cli.js serve --relay https://relay.example.com
```

Relay 자체를 개발할 때는 `pnpm dev:relay`로 로컬 `8787` 포트에서 실행합니다.

---

## 🛠️ CLI 레퍼런스

`@ax-devstudio/daemon`은 CLI 하나를 `latte`와 `ax-devstudio` 두 이름으로 제공합니다. 소스 체크아웃에서는 빌드한 뒤 alias를 추가하세요.

```bash
pnpm build
alias latte="node $PWD/packages/daemon/dist/cli.js"
```

```bash
# 저장소에 .latte/ 생성 (원칙 문서 3개 + gates.json), 기존 파일은 유지
latte init path/to/repo          # 옵션: --name <projectName>, --force, --json

# 저장소 전체 검사 또는 기준 커밋 대비 변경분 검사
latte check path/to/repo
latte check --changed origin/main --strict --json

# 설치된 AI CLI, 로그인, 버전, 로컬 세션 점검
latte doctor                     # 옵션: --json, --no-scan

# 로컬 데몬 시작 (HTTP + SSE + Latte + PTY + 시뮬레이터/브라우저 QA)
latte serve                      # 옵션: --port, --host, --relay <url>

# Relay를 거쳐 iPhone / iPad / Mac을 연결할 QR 코드와 6자리 코드 생성
latte pair --relay https://relay.example.com

# claude, codex, opencode, gemini, aside의 현재/최신 버전 확인 (agy는 현재 버전만)
latte cli status

# CLI 하나 또는 자동 업데이트를 지원하는 오래된 CLI 전체를 안전하게 업데이트하고 모델 카탈로그 갱신
latte cli update codex
latte cli update all
```

`latte relay register`는 이 컴퓨터를 Cloud Relay에 등록하고, `latte devnode serve`는 헤드리스 원격 노드를 실행합니다. 전체 옵션은 각 명령에 `--help`를 붙여 확인하세요.

macOS 앱에도 같은 CLI가 `/Applications/Latte.app/Contents/Resources/bin/ax-devstudio`에 들어 있습니다. `v0.2.0` 빌드에는 아직 `init`이 없으므로 이 명령은 소스 체크아웃에서 실행하세요.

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
