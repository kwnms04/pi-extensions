# subagent

마크다운 에이전트 정의(`.pi/agents/*.md`, `~/.pi/agent/agents/*.md`)를 읽어 `delegate-neon`의 격리된 `agy` + Pi MCP 브리지 엔진으로 단일·병렬 서브에이전트를 실행하는 Pi 확장 프로그램입니다.

## 특징

- **마크다운 에이전트 정의**: 역할 프롬프트, 허용 도구 목록(`tools`), 모드(`read`/`write`), `effort`, `model`을 `.md` 파일로 관리합니다.
  - 사용자 전역: `~/.pi/agent/agents/*.md` (`$PI_CODING_AGENT_DIR/agents`)
  - 프로젝트 로컬: `<cwd>/.pi/agents/*.md` (신뢰된 프로젝트에서만 로드되며, 같은 이름이면 전역 정의를 덮어씁니다)
  - 우선순위: 내장(`neon`, `scout`, `reviewer`, `researcher`) < 사용자 전역 < 프로젝트 로컬
- **내장 에이전트**: 별도 파일 없이 바로 쓸 수 있는 4개의 기본 에이전트(`neon`, `scout`, `reviewer`, `researcher`)를 제공합니다. 모든 내장 에이전트는 같은 이름의 `.md` 파일(사용자 전역 또는 프로젝트 로컬)로 덮어쓸 수 있습니다.
- **읽기 전용 `git_diff` 도구 (`deferred`)**: 부모 모델에는 노출되지 않고 서브에이전트(예: `reviewer`)만 브리지를 통해 호출할 수 있는 읽기 전용 diff 도구를 등록합니다.
- **에이전트별 도구 권한 제어**: `delegate-neon` MCP 브리지에서 에이전트가 선언한 Pi 도구만 노출합니다(`subagent` 재귀 호출은 항상 차단).
- **병렬 실행**: `tasks` 배열로 최대 8개(동시 4개) 서브에이전트를 한 번에 팬아웃 실행하거나, 모델이 `subagent` 도구를 병렬 호출할 수 있습니다.
- **백그라운드 실행**: `background: true`로 단일 실행 또는 `tasks` 배치를 백그라운드로 실행(최대 4개 동시 실행)하고 작업 ID(`sa1`, ...)를 즉시 반환받습니다. 완료되면 결과가 메시지로 자동 전달되며, UI 위젯(`subagent-jobs`)으로 진행 상황을 표시합니다.
- **대화 이어가기(`thread`)**: 이전 실행의 `thread` ID를 넘기면 역할 프롬프트를 중복 주입하지 않고 같은 Neon 대화를 이어갑니다.
- **`delegate-neon` 연동 공유**: `packages/delegate-neon/src/mcp-shim.mjs`와 `pi-neon-worker` 설정을 그대로 공유합니다. `agy` 연동 제거(`/neon uninstall`)는 `delegate-neon` 확장에서 합니다.

## 설치

```bash
# 전체 모노레포 Git 설치 (권장)
pi install ssh://git@github.com/kwnms04/pi-extensions.git

# 또는 로컬 클론에서 개별 설치
npm install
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

## 내장 에이전트

모든 내장 에이전트는 `~/.pi/agent/agents/<이름>.md` 또는 `<cwd>/.pi/agents/<이름>.md` 파일로 덮어쓸 수 있습니다.

> 서브에이전트는 부모 Pi에서 호출 가능한 도구만 쓸 수 있습니다. Pi 기본 활성 도구는 `read`, `bash`, `edit`, `write`뿐이므로 `scout`/`reviewer`가 `grep`, `find`, `ls`를 쓰려면 `~/.pi/agent/settings.json`에 `"defaultTools": ["+grep", "+find", "+ls"]`를 추가하고 Pi를 재시작하세요.

| 이름 | 도구 / 모드 | 용도 |
|---|---|---|
| `neon` | `mode: write` (모든 Pi 도구) | 역할 프롬프트 없는 범용 구현·조사 작업자 (예전 `delegate_neon` 대체) |
| `scout` | `read`, `grep`, `find`, `ls` (`effort: low`) | 읽기 전용 코드베이스 정찰: 관련 파일, 핵심 코드, 데이터 흐름, 시작 지점 파악 |
| `reviewer` | `read`, `grep`, `find`, `ls`, `git_diff` (`effort: high`) | `git_diff` 기반 코드 변경 사항, 계획, 제안 해법의 근거 중심 읽기 전용 리뷰 |
| `researcher` | `read`, `web_search`, `fetch_content`, `get_search_content`, `source_check` (`effort: medium`) | 다각도 검색과 원출처 검증을 통한 웹 리서치 |

## 도구 (`subagent`, `subagent_stop`, `git_diff`)

### `subagent`

- **단일 실행**: `{ agent: "reviewer", task: "...", thread?: "...", effort: "medium", background?: true }`
- **병렬 실행**: `{ tasks: [{ agent: "reviewer", task: "...", effort: "high" }, { agent: "verifier", task: "...", effort: "medium" }], background?: true }`
- **백그라운드 실행 (`background: true`)**: 입력과 에이전트 정의를 먼저 동기 검증한 뒤, 실행을 기다리지 않고 작업 ID(`sa1`, `sa2`, ...)를 즉시 반환합니다.
  - 실행 중인 백그라운드 작업은 최대 4개로 제한됩니다.
  - 작업이 끝나면(또는 오류가 발생하면) `subagent-job` 커스텀 메시지로 결과가 자동 전달되며(`triggerTurn: true`, `deliverAs: "steer"`), 별도로 폴링할 필요가 없습니다.
  - UI가 활성화된 환경에서는 `subagent-jobs` 위젯에 실행 중인 작업별 마지막 진행 줄(`▸ sa1 reviewer, scout · ...`)을 표시하고, 실행 중인 작업이 없으면 위젯을 자동으로 지웁니다.
  - 세션 종료(`session_shutdown`) 시 실행 중인 모든 백그라운드 작업을 중단합니다.
- **동적 활성화**: `session_start` 및 `/subagents refresh` 시 `neon.json`의 `enabled`가 `false`이거나 `agy` 실행 파일을 찾지 못하면 `subagent`와 `subagent_stop` 도구를 함께 비활성화하며, 조건이 복구되면 다시 활성화합니다(사용자가 직접 비활성화한 상태는 유지).

### `subagent_stop`

- **파라미터**: `{ id: "sa1" }`
- 실행 중인 백그라운드 서브에이전트 작업을 중단(`AbortController.abort()`)합니다. 중단된 작업은 별도 턴을 유발하는 완료 메시지를 보내지 않습니다.
- 알 수 없거나 이미 종료된 작업 ID를 넘기면 현재 실행 중인 작업 ID 목록과 함께 오류를 반환합니다.

### `git_diff`

- **`deferred` 노출**: `exposure: "deferred"`로 등록되어 부모 모델에는 선언되지 않으며, `git_diff` 권한이 있는 서브에이전트가 MCP 브리지를 통해서만 호출할 수 있습니다.
- **읽기 전용**: 현재 작업 트리 변경 사항(`git diff`)과 추적되지 않은 파일 목록(`git ls-files --others --exclude-standard`)을 반환합니다. 50,000자를 초과하면 결과를 잘라내고 축약 안내를 붙입니다.
- **파라미터**:
  - `base` (선택, 기본값 `"HEAD"`): 작업 트리와 비교할 Git ref(브랜치, 커밋 등; `-`로 시작하는 값은 차단)
  - `path` (선택): diff 및 untracked 파일 조회를 특정 경로로 제한
  - `stat` (선택): 전체 패치 대신 `--stat` 요약만 반환

## 슬래시 명령

- `/subagents`: 발견된 에이전트 목록, 파싱 오류, Neon 연동 상태를 표시합니다.
- `/subagents jobs`: 현재 세션의 백그라운드 서브에이전트 작업 목록(실행 중 및 종료된 작업 상태)을 표시합니다.
- `/subagents stop <id>`: 실행 중인 백그라운드 서브에이전트 작업을 중단합니다.
- `/subagents refresh`: `neon.json` 설정과 `agy` 모델 목록을 다시 불러오고 `subagent`·`subagent_stop` 도구 활성 상태를 동기화합니다.
- `/subagents install`: `delegate-neon`의 `pi-neon` MCP 중계기와 `pi-neon-worker` 에이전트를 `agy`에 등록합니다.

## 테스트

```bash
npm test -w subagent
```

## 라이선스

MIT
