# Spec: Opus → Neon 위임 (`delegate-neon` 엔진 + `subagent` 도구)

> **현행 아키텍처 업데이트 노트:** 이 문서는 2026-12-04 초기 설계(`delegate_neon` 단일 도구 등록, MCP 브리지 미사용, `agy` 내장 코딩 도구 직접 사용, `neon.web` 옵션)를 바탕으로 작성되었으나, 이후 구현에서 아래 구조로 발전·대체되었다.
> - **`delegate-neon` (`packages/delegate-neon`)**: 도구를 직접 등록하지 않고 격리된 Neon 위임 엔진(`delegate-neon/engine`)과 `/neon` 관리 명령을 제공한다.
>   - `agy` 내장 코딩 도구와 사용자 커스터마이징(스킬·규칙·플러그인·훅)을 `pi-neon-worker` 에이전트 정의와 실행 단위 `--settings` `deny` 규칙으로 차단한다.
>   - 실행 단위 Unix 소켓 MCP 브리지(`bundle/mcp-shim.js` ↔ `startMcpBridge`)로 **Pi가 제공하는 도구만** `ctx.executeTool()`을 통해 노출하고, 수정 파일·실행 명령·거부 내역을 브리지가 직접 관찰한다.
>   - `getSharedNeonExtension()`(`Symbol.for("pi-extension.delegate-neon.shared")`)으로 같은 Pi 프로세스의 형제 확장과 `NeonExtension` 상태(설정, `agy` 실행 파일, 모델 목록 캐시)를 공유한다.
> - **`subagent` (`packages/subagent`)**: `delegate-neon/engine`을 사용해 `subagent` 도구(`executionMode: "parallel"`)를 등록한다. 마크다운 에이전트 정의(`.pi/agents/*.md`, `~/.pi/agent/agents/*.md`)와 **내장 `neon` 에이전트**(예전 `delegate_neon` 대체)를 단일·병렬 실행하며 `/subagents` 명령을 제공한다.

작성: 2026-12-04 (초기 합의) / 현행 아키텍처 반영

## Problem Statement

나는 Pi에서 Claude 브리지를 통해 Opus로 작업하는 환경이 마음에 든다. 여기에 Antigravity 구독(Gemini 4 Neon)도 함께 활용하고 싶었지만, Antigravity를 Pi의 모델 통로로 쓰는 방식은 막혔다. Antigravity 서버가 Pi 기본 시스템 프롬프트 문장이 담긴 요청을 의도적으로 429로 거부하기 때문이다. 이 차단을 프롬프트 변조로 피하는 것은 약관을 명시적으로 위반하지 않는다는 원칙에 어긋나므로 하지 않는다.

그 결과 Google 구독의 Gemini 할당량은 Pi 작업에 전혀 쓰이지 못하고, 구현 작업의 토큰은 비싼 Opus(Claude 구독) 컨텍스트와 할당량에서 모두 나간다.

## Solution

Pi 안에서 지휘 모델(예: Opus)이 계획·분할·검증을 맡고, 조사·구현은 `subagent` 도구(백엔드: `delegate-neon` 엔진)로 `agy`의 Gemini 4 Neon에게 맡긴다. Neon은 Pi 시스템 프롬프트를 싣지 않고 **`agy` 자신의 기본 프롬프트를 유지**한 채 격리 실행되며, 실행 단위 Unix 소켓 MCP 브리지를 통해 **Pi가 허용한 도구만** 호출한다. 작업이 끝나면 최종 보고와 브리지가 직접 관찰한 작업 요약을 지휘 모델에게 돌려준다.

- 범용 위임은 내장 `neon` 에이전트(`{ agent: "neon", task: "..." }`)로 실행하며, 역할별 마크다운 에이전트(`.pi/agents/*.md`, `~/.pi/agent/agents/*.md`)를 정의해 도구 허용 목록과 역할을 세분화할 수 있다.
- 단일 실행(`agent` + `task`)과 병렬 팬아웃 실행(`tasks`, 최대 8개·동시 4개)을 모두 지원한다.
- 진행 상황은 Pi 화면에 실시간으로 보인다.
- 에이전트의 `tools` 허용 목록 또는 `mode`(`read` | `write`)로 도구 권한을 제어한다.
- 후속 지시는 같은 Neon 대화(`thread`)를 이어가 캐시와 맥락을 살린다.
- `bridge` 프로바이더(`claude-bridge`)는 Claude 전용으로 분리되어 있다.

## User Stories

### 역할 분담과 429 회피
1. Pi 사용자로서, 지휘 모델과 대화하는 그대로 구현·조사 작업이 Neon에게 넘어가길 원한다. 그래야 Gemini 구독 할당량을 Pi 작업에 쓸 수 있다.
2. Pi 사용자로서, 지휘 모델이 계획과 검증에 집중하길 원한다. 그래야 비싼 컨텍스트와 Claude 할당량을 아낄 수 있다.
3. Pi 사용자로서, Antigravity의 하네스 차단을 우회하지 않는 방식이길 원한다. 그래야 계정을 약관 위반 위험에 노출하지 않는다.
4. Pi 사용자로서, Neon이 Pi 시스템 프롬프트가 아닌 `agy` 자신의 기본 프롬프트로 일하길 원한다.

### 위임 인터페이스·권한·이어가기
5. 지휘 모델로서, 작업 지시문 하나로 범용 `neon` 또는 역할별 서브에이전트에게 일을 맡기고 결과를 받길 원한다.
6. 지휘 모델로서, 조사·리뷰는 읽기 전용(`mode: read` 또는 읽기 도구 허용 목록)으로 맡기고, 구현은 쓰기 권한(`mode: write` 또는 필요한 도구 허용 목록)으로 맡기길 원한다.
7. 지휘 모델로서, 독립적인 읽기 전용 조사나 다각도 리뷰는 `tasks` 배열로 병렬 실행할 수 있길 원한다.
8. 지휘 모델로서, 위임마다 생각 수준(`low`, `medium`, `high`, `xhigh`, `max`)을 고르거나 생략 시 에이전트·설정 기본값(`high`)이 쓰이고, 미지원 단계면 가장 가까운 단계가 쓰이길 원한다.
9. 지휘 모델로서, 결과에 대화 ID(`thread`)를 받고 `thread`를 넘겨 같은 Neon 대화를 이어가길 원한다(이어가기 시 역할 프롬프트 중복 주입 없음). 생략하면 새 대화가 열리길 원한다.

### 결과 요약·진행 표시·중단
10. 지휘 모델로서, 최종 보고와 함께 브리지가 직접 관찰한 수정 파일 목록, 실행 명령과 성패, 거부된 도구 호출, 상태(완료/오류/중단), 사용 토큰을 받길 원한다.
11. 지휘 모델로서, 결과가 너무 길면 단일 실행 약 2만 자(병렬 실행 전체 약 2만 4천 자 예산 분배)에서 잘리고 잘렸다는 표시가 있길 원한다. 작업 과정 전체는 지휘 모델 컨텍스트에 들어오지 않아야 한다.
12. 지휘 모델로서, 오류가 나면 `isError`와 함께 원인 한 줄이 붙어 재시도 여부를 판단할 수 있길 원한다.
13. 지휘 모델로서, 위임 지침(기본 위임 원칙, 완결된 지시문 작성, 병렬 시 쓰기 충돌 주의, `thread` 활용, 쓰기 위임 후 직접 검증)과 사용 가능한 에이전트 카탈로그가 시스템 프롬프트에 제공되길 원한다.
14. Pi 사용자로서, 위임 실행 중 최근 Pi 도구 호출 단계와 경과 시간이 실시간으로 보이되 생각이나 출력 본문은 노출되지 않길 원한다.
15. Pi 사용자로서, 위임 중 Esc로 중단하면 즉시 SIGTERM이 전달되고 5초 내 미종료 시 SIGKILL로 정리되며, 그때까지 수정된 파일 목록과 `thread`가 지휘 모델에게 전달되길 원한다.

### 격리·설정·관리·테스트
16. Pi 사용자로서, Neon이 `agy` 내장 도구(파일·셸·웹·브라우저·하위 에이전트·swarm), 사용자 커스터마이징(스킬·규칙·플러그인·워크스페이스 훅), 타 사용자 MCP 서버를 쓰지 않고 오직 Pi 브리지가 노출한 도구만 사용하길 원한다.
17. Pi 사용자로서, `--dangerously-skip-permissions` 없이 실행 단위 `--settings` 허용·거부 규칙으로 권한이 통제되고, 사용자 `settings.json`은 바뀌지 않길 원한다.
18. Pi 사용자로서, `mcp_config.json`의 `pi-neon` 항목과 `pi-neon-worker` 에이전트가 확장 로드 시 자동으로 수정되지 않고 `/neon install` (또는 `/subagents install`)을 실행할 때만 등록되며, 일반 `agy` 사용 시에는 비활성(도구 0개)이길 원한다. 제거는 `/neon uninstall`로 다른 MCP 항목을 보존하며 처리되길 원한다.
19. Pi 사용자로서, 작업 폴더가 심볼릭 링크 경로여도 실제 경로(`realpath`)로 정상 동작하길 원한다.
20. Pi 사용자로서, `neon.json`(전역·신뢰된 프로젝트)과 `NEON_*` 환경변수로 활성화 여부, `agy` 경로, 모델, 기본 생각 수준, 시간 제한(기본 없음), 디버그 로그를 설정하고 `/neon`·`/subagents`로 상태를 확인하길 원한다.
21. 유지보수자로서, 가짜 `agy` 기반 단위 테스트(`npm test -w delegate-neon`, `npm test -w subagent`)와 실제 `agy` 격리 통합 점검(`npm run check:neon`)으로 회귀를 확인하길 원한다.

## Implementation Decisions

### 1. 패키지 분리 및 공유 상태
- **`packages/delegate-neon`**:
  - Pi 도구를 직접 등록하지 않는다.
  - `./engine` (`src/engine.ts`)으로 `delegate`, `formatResult`, `piToolHost`, `NeonExtension`, `getSharedNeonExtension`, `inspectNeonAgy`, `installNeonAgy`, `uninstallNeonAgy`, `resolveShimPath`, `loadConfig`, `EFFORTS`, `filterToolsForMode` 등을 형제 패키지에 내보낸다.
  - `getSharedNeonExtension()`은 `globalThis[Symbol.for("pi-extension.delegate-neon.shared")]`에 `NeonExtension` 싱글톤을 보관해 `delegate-neon`과 `subagent`가 같은 설정·`agy` 경로·모델 목록 캐시(`~/.pi/agent/delegate-neon/agy-models.json`)를 공유한다.
  - `/neon`, `/neon install`, `/neon uninstall`, `/neon refresh` 슬래시 명령을 등록한다.
- **`packages/subagent`**:
  - `subagent` 도구(`executionMode: "parallel"`)를 등록한다.
  - 내장 `neon` 에이전트(`mode: "write"`, 빈 역할 프롬프트, 모든 Pi 도구)를 최저 우선순위로 제공하고, `~/.pi/agent/agents/*.md`(user)와 신뢰된 프로젝트의 `<cwd>/.pi/agents/*.md`(project)를 로드해 덮어쓸 수 있게 한다.
  - `session_start` 및 `/subagents refresh`에서 `neon.config.enabled && !!neon.agyExe` 상태에 따라 `subagent` 도구 활성 상태를 동적으로 동기화한다(사용자가 수동으로 끈 경우는 건드리지 않고, 자신이 비활성화한 경우에만 재활성화).
  - `before_agent_start`에서 `subagent` 도구가 활성 상태이면 에이전트 카탈로그를 시스템 프롬프트에 덧붙인다.
  - `/subagents`, `/subagents refresh`, `/subagents install` 슬래시 명령을 등록한다.

### 2. 도구 인터페이스 (`subagent`)
- **단일 실행**: `{ agent, task, thread?, effort? }`
- **병렬 실행**: `{ tasks: [{ agent, task, thread?, effort? }, ...] }` (`1`~`8`개, 동시 실행 `MAX_CONCURRENCY = 4`).
- `effort` 허용 값: `low` | `medium` | `high` | `xhigh` | `max`. 우선순위는 호출 인자 `effort` > 에이전트 frontmatter `effort` > `neon.json` `effort`(기본 `high`).
- 역할 프롬프트 주입: `thread`가 없고 에이전트 본문(`systemPrompt`)이 있으면 `<role name="...">...</role>\n\n<task>...</task>`로 감싸 전달하고, `thread`를 이어갈 때는 작업 문장만 전달한다.
- 출력(텍스트):
  - 단일 실행: `formatResult()` — 에이전트 보고 + 브리지 관찰 요약(`status`, `thread`, `tokens`, `time`, `files modified`, `commands run`, 선택 `denied by permissions`), 최대 `MAX_RESULT_CHARS = 20_000`자.
  - 병렬 실행: `formatParallelResults()` — 전체 요약 헤더(완료/실패/중단 수, 총 토큰, 전체 수정 파일) + 각 에이전트 섹션(총 예산 `MAX_PARALLEL_RESULT_CHARS = 24_000`자 분배).
- 진행 표시(`onUpdate`): 단일 실행은 최근 Pi 도구 호출 단계(최대 5줄)와 경과 시간, 병렬 실행은 슬롯별 상태(`queued`/`running`/`completed`/`error`/`aborted`)·최근 단계·경과 시간을 1초 간격 및 도구 호출 시 갱신한다.
- 지침(`promptGuidelines`): 기본 위임 원칙, 내장 `neon` vs 역할별 에이전트 선택, 완결된 지시문(프로젝트 규칙 포함), 병렬 실행 시 쓰기 충돌 회피, `thread` 이어가기 및 쓰기 후 직접 검증을 안내한다.

### 3. `agy` 격리 실행 및 작업자 에이전트 (`pi-neon-worker`)
- **설치·제거(명시적 실행만 허용)**:
  - `/neon install` 또는 `/subagents install`을 실행해야 `~/.gemini/config/mcp_config.json`(또는 `$NEON_AGY_CONFIG_DIR/mcp_config.json`)에 `pi-neon` 항목(`command: process.execPath`, `args: [<delegate-neon>/bundle/mcp-shim.js]`, `timeoutSeconds: 86400`)을 원자적으로 등록하고, `agents/pi-neon-worker/agent.md`를 생성/갱신한다(레거시 `pi-neon-worker-web` 디렉터리도 정리).
  - `/neon uninstall`은 `pi-neon` MCP 항목(다른 서버 항목 보존)과 `pi-neon-worker` 디렉터리를 제거한다.
  - 기존 JSON이 손상된 경우 수정하지 않고 오류를 반환한다.
- **작업자 에이전트 정의 (`pi-neon-worker`)**:
  - 본문은 비워 `agy` 기본 프롬프트를 그대로 유지한다(429 회피).
  - `excludeDefaultComponents`는 넣지 않는다(넣으면 MCP도 제거됨).
  ```yaml
  name: pi-neon-worker
  description: "delegate-neon: isolated Pi-tool worker for delegate_neon"
  mainAgent: true
  subagent: false
  model: inherit
  inheritCustomizations: false
  inheritMcp: true
  agents: []
  skills: []
  rules: []
  tools: []
  ```
- **실행 인자 및 환경**:
  - `--print=<task>`, `--output-format stream-json`, `--disable-slash-commands`, `--agent pi-neon-worker`, `--model "<표시 이름>"`, `--settings <권한 JSON>`, `thread`가 있으면 `--conversation <thread>`.
  - 작업 폴더는 `realpathSync(cwd)`로 넘기고, 환경변수에 `PWD`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `PI_NEON_SOCKET`, `PI_NEON_TOKEN`을 전달한다.
  - 모델 표시 이름은 `agy models` 파싱 결과에서 지정 모델과 가장 가까운 지원 `effort` 단계를 선택해 정한다.
- **실행 단위 `--settings` 권한 규칙**:
  - `permissions.allow`: `["mcp(pi-neon/*)"]`
  - `permissions.deny`: `["read(*)", "write_file(*)", "command(*)", "read_url(*)", ...다른 사용자 MCP 서버마다 "mcp(<name>/*)"]`
  - `deny`가 `allow`보다 우선하므로 사용자 `settings.json`에 넓은 허용 규칙이 있어도 `agy` 내장 동작과 타 MCP 서버를 차단한다. `--dangerously-skip-permissions`는 사용하지 않으며 사용자 `settings.json`도 수정하지 않는다.

### 4. 실행 단위 Unix 소켓 MCP 브리지 (`mcp-bridge.ts`, `mcp-shim.ts`, `tool.ts`)
- `bundle/mcp-shim.js`는 `mcp_config.json`에 등록되는 경량 stdio MCP 서버다. `PI_NEON_SOCKET`과 `PI_NEON_TOKEN`이 모두 설정되어 있지 않으면 `tools/list`에서 빈 배열(`[]`)을 돌려주고 `tools/call`을 거부해 일반 `agy` 사용 시 비활성 상태를 유지한다.
- 위임 실행마다 `startMcpBridge()`가 `tmpdir()` 아래 `0700` 임시 디렉터리에 `0600` Unix 소켓(`s.sock`)과 무작위 24바이트 hex 토큰(`timingSafeEqual` 검증)을 띄운다. 실행 종료 시 소켓과 임시 디렉터리를 정리한다.
- 노출 도구 필터링(`filterToolsForMode`):
  - `excludeTools`에 든 도구는 항상 제외한다(`subagent` 실행 시 `["subagent", "delegate_neon"]`로 재귀 차단).
  - `allowedTools`가 명시되면 해당 목록의 Pi 도구만 노출한다(빈 배열 `[]`이면 도구 0개).
  - `allowedTools`가 없으면 `mode === "read"`일 때 `READ_ONLY_TOOLS`(`read`, `grep`, `find`, `ls`), `mode === "write"`일 때 제외 목록 외 모든 Pi 도구를 노출한다.
- 실제 도구 실행은 `piToolHost(ctx)`가 `ctx.executeTool(name, args, { signal })`로 위임하며, 브리지가 직접 다음을 관찰한다:
  - 호출 시작(`onStart`): 진행 표시 줄 갱신.
  - 파일 수정(`onFileModified`): `write`, `edit` 성공 시 경로 기록.
  - 명령 실행(`onCommand`): `bash`, `powershell` 명령과 성패 기록.
  - 권한 거부(`onDenied`): 허용 목록 밖 도구 호출 시도 기록.

### 5. 이벤트 해석·격리 위반·중단
- `agy` `stream-json`의 `step_update`와 `result` 이벤트를 읽는다.
  - `agent_response`의 `text_delta`로 마지막 응답 본문을 수집하고, `DONE` 단계의 `usage`(`input_tokens`, `output_tokens`, `cache_read_tokens`)를 합산해 이번 위임 실행분의 토큰 사용량을 보고한다.
  - `tool` 단계가 성공(`DONE`, 비오류)했을 때 `tool_name`이 `call_mcp_tool`이 아니거나 `ServerName`이 `pi-neon`이 아니면 격리 위반(`violation`)으로 즉시 `stop()`하고 `status: "error"`로 종료한다.
- 중단 신호(`AbortSignal`) 또는 `timeoutMin` 도달 시 `runAbort`로 진행 중인 Pi 도구를 취소하고 `agy`에 SIGTERM을 보낸다. `KILL_GRACE_MS`(5초) 뒤에도 종료되지 않으면 SIGKILL을 보낸다. 중단 결과에도 그때까지 관찰된 수정 파일·명령·`thread`를 담는다.

### 6. 설정
- 병합 순서(뒤가 우선): 기본값 → `~/.pi/agent/neon.json`(또는 `$PI_CODING_AGENT_DIR/neon.json`) → 신뢰된 프로젝트의 `.pi/neon.json` → 환경변수.
- 항목: `enabled`(기본 `true`), `executable`(기본 빈 값, `agy`/`antigravity` PATH 탐색), `model`(기본 `gemini-4-neon`), `effort`(기본 `high`), `timeoutMin`(기본 없음/`null`), `debug`(기본 `false`).
- 환경변수: `NEON_ENABLED`, `NEON_AGY_EXECUTABLE`, `NEON_AGY_CONFIG_DIR`(기본 `~/.gemini/config`), `NEON_MODEL`, `NEON_EFFORT`, `NEON_DEBUG`(`~/.pi/agent/delegate-neon/debug.log`).

## Testing Decisions

- 외부에서 관찰되는 동작(도구 반환 결과, `onUpdate` 출력, `agy` 전달 인자·환경·권한, MCP 브리지 필터링·관찰, 중단·오류 처리)을 중심으로 검증한다.
- **단위 테스트 (`npm test -w delegate-neon`, `npm test -w subagent`)**:
  - `delegate-neon`: `agy models` 파싱·가장 가까운 effort 선택, 설정 병합·환경변수, 가짜 `agy` 스크립트와 실제 Unix 소켓 MCP 브리지/`mcp-shim`을 통한 `read`/`write` 모드 필터링·도구 실행·관찰 요약·2만 자 자르기·SIGTERM/SIGKILL 중단·오류/격리 위반·설치/제거 원자성.
  - `subagent`: 내장 `neon` 및 마크다운 frontmatter 파싱·우선순위·오류 수집, 단일/병렬 실행·동시성 제한·`thread` 시 역할 프롬프트 생략·진행 표시·부분/전체 실패 및 중단 처리.
- **실제 통합 점검 (`npm run check:neon` / `npm run check:neon -w delegate-neon`)**:
  - 필요 시 `mcp_config.json`과 `pi-neon-worker`를 임시 설치하고 종료 시 원복한다.
  - 429 없이 완료되는지, `agy` 내장 코딩·서브에이전트·웹·브라우저 도구가 노출되지 않는지, 사용자 플러그인·`AGENTS.md`·워크스페이스 훅(`.agents/hooks.json`)이 차단되는지, `read` 모드에서 쓰기 거부·`write` 모드에서 Pi `read`/`write`/`bash` 실행 및 파일/명령 관찰이 되는지, `thread` 이어가기와 `--`로 시작하는 작업 문장이 정상 동작하는지 확인한다.

## Out of Scope

- `agy`를 Pi 모델 프로바이더로 쓰는 것, Pi 시스템 프롬프트를 `agy`에 싣는 것, Antigravity 하네스 차단을 우회하는 모든 방식(문구 변조, 사용자 메시지로 옮기기, 대체 프롬프트).
- `agy` 내장 도구(`view_file`, `write_to_file`, `run_command`, `search_web`, `read_url_content`, 브라우저, `agy` 하위 에이전트·swarm, 타 사용자 MCP 서버) 허용 및 `--dangerously-skip-permissions`.
- 비동기 백그라운드 위임(작업 ID 반환 후 별도 폴링 조회).
- npm 등 외부 배포(개인용 `private` 패키지 유지).

## Further Notes

- 배경 측정(2026-12-04, agy 1.5.22): Antigravity는 시스템 프롬프트에 "You are a coding assistant running inside pi"가 있으면 할당량과 무관하게 429를 낸다(3/3 재현, 공개 이슈 #6655와 일치).
- 초기 설계에서는 `agy` 내장 코딩 도구와 `AGENTS.md` 자동 로드를 허용하는 안을 검토했으나, 실제 운영에서는 도구 권한·사용자 플러그인·워크스페이스 훅 격리와 에이전트별 Pi 도구 allowlist 일관성이 중요해 `pi-neon-worker`(`tools: []`, `inheritCustomizations: false`) + 실행 단위 Pi MCP 브리지 구조로 전환했다. 이에 따라 `subagent` 지침에서 프로젝트 규칙이 필요하면 작업 지시문에 명시하도록 안내한다.
- 비용 관점: 총 토큰은 위임 고정 비용만큼 늘 수 있으나 지휘 모델(Claude 구독)과 작업자(Google 구독) 할당량이 분리되고, 지휘 모델 컨텍스트에는 작업자의 최종 보고와 브리지 요약만 쌓인다.
