# subagent

마크다운 에이전트 정의(`.pi/agents/*.md`, `~/.pi/agent/agents/*.md`)를 읽어 `delegate-neon`의 격리된 `agy` + Pi MCP 브리지 엔진으로 단일·병렬 서브에이전트를 실행하는 Pi 확장 프로그램입니다.

## 특징

- **마크다운 에이전트 정의**: 역할 프롬프트, 허용 도구 목록(`tools`), 모드(`read`/`write`), `effort`, `model`을 `.md` 파일로 관리합니다.
  - 사용자 전역: `~/.pi/agent/agents/*.md` (`$PI_CODING_AGENT_DIR/agents`)
  - 프로젝트 로컬: `<cwd>/.pi/agents/*.md` (신뢰된 프로젝트에서만 로드되며, 같은 이름이면 전역 정의를 덮어씁니다)
  - 우선순위: 내장(`neon`) < 사용자 전역 < 프로젝트 로컬
- **내장 `neon` 에이전트**: 역할 프롬프트 없이 모든 Pi 도구(`mode: write`)로 동작하는 범용 작업자입니다. 예전 `delegate_neon` 도구를 대체하며, 같은 이름의 `.md` 파일로 덮어쓸 수 있습니다.
- **에이전트별 도구 권한 제어**: `delegate-neon` MCP 브리지에서 에이전트가 선언한 Pi 도구만 노출합니다(`subagent` 재귀 호출은 항상 차단).
- **병렬 실행**: `tasks` 배열로 최대 8개(동시 4개) 서브에이전트를 한 번에 팬아웃 실행하거나, 모델이 `subagent` 도구를 병렬 호출할 수 있습니다.
- **대화 이어가기(`thread`)**: 이전 실행의 `thread` ID를 넘기면 역할 프롬프트를 중복 주입하지 않고 같은 Neon 대화를 이어갑니다.
- **`delegate-neon` 연동 공유**: `packages/delegate-neon/bundle/mcp-shim.js`와 `pi-neon-worker` 설정을 그대로 공유합니다. `agy` 연동 제거(`/neon uninstall`)는 `delegate-neon` 확장에서 합니다.

## 설치 및 빌드

```bash
# 모노레포 루트에서 실행
npm install
npm run build -w delegate-neon
npm run build -w subagent

# 루트 일괄 설치 시 자동 인식, 또는 개별 설치:
pi install /path/to/pi-extension/packages/subagent
```

`agy` 연동이 아직 설치되지 않았다면 Pi에서 `/subagents install` (또는 `/neon install`)을 한 번 실행하세요.

## 에이전트 파일 형식

예시: `.pi/agents/reviewer.md`

```markdown
---
name: reviewer
description: 버그, 엣지 케이스, 회귀를 점검하는 읽기 전용 코드 리뷰어
tools: read, grep, find, ls
effort: high
---

변경된 코드에서 버그, 누락된 예외 처리, 타입/경계 조건 문제를 찾아 파일과 줄 번호 중심으로 간결하게 보고하세요.
```

예시: `.pi/agents/verifier.md` (파일 수정 없이 읽기 + 테스트 실행만 허용)

```markdown
---
name: verifier
description: 테스트와 타입 검사를 실행해 변경 사항을 검증
tools:
  - read
  - grep
  - bash
effort: medium
---

테스트와 빌드를 실행하고 실패 원인을 정확히 보고하세요. 파일은 수정하지 마세요.
```

지원 frontmatter 필드:

| 필드 | 설명 | 기본값 |
|---|---|---|
| `name` | 에이전트 이름 | 파일명(`.md` 제외) |
| `description` | 에이전트 설명 (시스템 프롬프트 카탈로그에 노출) | `""` |
| `tools` | 허용할 Pi 도구 목록 (`a, b`, `[a, b]`, 또는 YAML 리스트; `[]`면 도구 없음) | 생략 시 `mode` 따름 |
| `mode` | `tools` 미지정 시 사용할 모드 (`read` \| `write`) | `read` |
| `effort` | 생각 수준 (`low` \| `medium` \| `high` \| `xhigh` \| `max`) | `neon.json` 설정값 |
| `model` | `agy` 모델 ID | `neon.json` 설정값 (`gemini-4-neon`) |

## 도구 (`subagent`)

- **단일 실행**: `{ agent: "reviewer", task: "...", thread?: "...", effort?: "medium" }`
- **병렬 실행**: `{ tasks: [{ agent: "reviewer", task: "..." }, { agent: "verifier", task: "..." }] }`
- **동적 활성화**: `session_start` 및 `/subagents refresh` 시 `neon.json`의 `enabled`가 `false`이거나 `agy` 실행 파일을 찾지 못하면 `subagent` 도구를 자동으로 비활성화하며, 조건이 복구되면 다시 활성화합니다(사용자가 직접 비활성화한 상태는 유지).

## 슬래시 명령

- `/subagents`: 발견된 에이전트 목록, 파싱 오류, Neon 연동 상태를 표시합니다.
- `/subagents refresh`: `neon.json` 설정과 `agy` 모델 목록을 다시 불러오고 `subagent` 도구 활성 상태를 동기화합니다.
- `/subagents install`: `delegate-neon`의 `pi-neon` MCP 중계기와 `pi-neon-worker` 에이전트를 `agy`에 등록합니다.

## 테스트

```bash
npm test -w subagent
```

## 라이선스

MIT
