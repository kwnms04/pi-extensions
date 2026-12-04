# pi-bridge 설계

> **2026-12-04 변경:** agy를 Pi 모델로 쓰는 부분(아래 표의 agy 관련 행, 중계 서버, 소켓, `mcp_config.json` 등록, 제한 에이전트)은 폐기되어 코드에서 제거됐다. Antigravity가 Pi 프롬프트를 429로 거부하기 때문이다. `bridge` provider는 Claude 전용이고, agy는 `delegate_neon` 도구로만 쓴다. 현행 설계는 [specs/neon-delegation.md](specs/neon-delegation.md)를 따른다. 실제 agy 격리 점검은 `npm run check:neon`.

Pi의 provider로 Claude(로그인된 `claude` CLI)와 Antigravity(로그인된 `agy` CLI)를 함께 제공한다.
두 CLI는 모델 호출 통로로만 쓰며, CLI 자체 도구는 하나도 노출하지 않는다. 모델이 보는 도구는 Pi 도구뿐이다.
브리지는 OAuth 토큰을 직접 다루지 않는다. 개인용(`"private": true`, `pi install <로컬 경로>`).

참고 구현: `@vanillagreen/pi-claude-bridge` 5.0.7 (MIT), `@3d24rd0/pi-antigravity-bridge` 1.4.1.

## 구조

```
Pi ──streamSimple──▶ bridge provider
 ▲                     ├─ Claude 엔진: Agent SDK query() ── in-process MCP (Pi 도구)
 │                     └─ agy 엔진: agy --print (턴마다) ── stdio 중계 서버 ── unix 소켓 ──┐
 └── Pi가 도구 실행 ◀── 대기 중인 MCP 호출 ◀──────────────────────────────────────────────┘
```

도구 왕복: 모델이 도구를 부르면 MCP 호출을 대기시키고 Pi 메시지를 `stopReason: "toolUse"`로 끝낸다.
Pi가 도구를 실행해 결과와 함께 `streamSimple`을 다시 부르면, 대기 중인 MCP 호출을 마저 처리한다.

## 결정 사항

| # | 주제 | 결정 |
|---|---|---|
| 1 | 패키지 | 두 엔진을 한 패키지로 새로 작성 |
| 2 | Claude 엔진 | Agent SDK `query()` + in-process MCP |
| 3 | agy 실행 | 턴마다 `agy --print --output-format stream-json`, `--conversation <id>`로 이어가기 |
| 4 | agy ↔ Pi 도구 | stdio 중계 서버를 `mcp_config.json`에 한 번만 등록. agy를 띄울 때 환경변수로 소켓 경로와 토큰을 넘김. 환경변수가 없으면 도구 0개 |
| 5 | 중계 서버 등록 | 확장 로드 시 자동(없거나 경로가 바뀐 경우만). 다른 항목 보존, 원자적 쓰기, JSON 파싱 실패 시 건드리지 않고 경고. 제거는 `/bridge uninstall` |
| 6 | agy 모델 | Gemini 4 Neon/Carbon/Hydrogen. 생각 수준은 Pi thinking level → `(Low)`…`(XHigh)`, 미지원 시 가장 가까운 단계 |
| 7 | Provider | `bridge` 하나. `session_start` 때 로그인된 엔진의 모델만 다시 등록 |
| 8 | 메타데이터 | Pi 내장 카탈로그(`anthropic`, `google`) 기준. agy는 `agy models` ∩ `google` 카탈로그. 비용 0 |
| 9 | 시스템 프롬프트 | 두 엔진 모두 Pi 시스템 프롬프트로 교체(Claude `systemPrompt: string`, agy 에이전트 파일 본문) |
| 10 | CLI 설정 격리 | Claude `settingSources: []`, `strictMcpConfig`, `ENABLE_CLAUDEAI_MCP_SERVERS=0`. agy `inheritCustomizations: false`, `skills/rules/agents: []` |
| 11 | 히스토리 어긋남 | Claude는 `cc-session-io`로 세션 파일 재구성 후 `--resume`. agy는 새 대화 + Pi 히스토리 텍스트 기록을 에이전트 파일 본문에 넣음 |
| 12 | 긴 도구 호출 | agy 서버 항목 `timeoutSeconds: 86400` |
| 13 | Esc | Claude `interrupt()`. agy는 SIGTERM 후 같은 대화로 이어가기. 5초 내 미종료 시 SIGKILL 후 재구성 |
| 14 | agy 이미지 | 브리지 전용 `read_attachment` 도구(메모리에서 응답, Pi로 넘기지 않음) |
| 15 | 권한 | Claude `permissionMode: "dontAsk"` + `allowedTools: ["mcp__bridge__*"]` (+ `tools: []`, `disallowedTools`). agy는 `--settings '{"permissions":{"allow":["mcp(pi-bridge/*)"]}}'`, `--dangerously-skip-permissions` 미사용 |
| 16 | 설정 | `~/.pi/agent/bridge.json` + 신뢰된 프로젝트의 `.pi/bridge.json` + 환경변수. `/bridge` 상태 명령 |
| 17 | 배포 | 개인용, `"private": true` |
| 18 | 동시 실행 | 활성 세션 하나 + 일회성 요청(`cacheRetention: "none"`) + Pi 여러 개 실행. 같은 프로세스에서 두 번째로 로드되면 등록을 건너뛰고 경고 |
| 19 | 테스트 | 단위 테스트(가짜 CLI 포함) + 명령으로만 실행하는 통합 테스트(격리 확인 포함) |
| 20 | 순서 | 뼈대 → Claude → agy → 히스토리 재구성 → 마무리 |

## 세부 사항

- 중계 서버: `bundle/agy-shim.js`, 시스템 `node` 절대 경로로 실행. MCP 서버 이름 `pi-bridge`.
- 소켓: `~/.pi/agent/bridge/run/`(0700). agy 실행마다 무작위 토큰을 환경변수로 넘기고 중계 서버가 인증에 사용.
- agy 에이전트 파일: `~/.gemini/config/agents/pi-bridge-<내용 해시>/agent.md` + `.pid`. 로드 시 주인 없는 것 정리.
  `tools: []`, `inheritMcp: true`, `excludeDefaultComponents`는 넣지 않음(넣으면 MCP도 사라짐).
- 사용량: agy는 대화 누적값을 보내므로 직전 턴과의 차이를 보고.
- 세션 저장: 엔진과 대화 ID를 Pi 세션 파일의 커스텀 항목으로 기록. 포크한 세션에서는 복원하지 않음.
- 안전장치: Pi 도구가 아닌 호출(agy의 `call_mcp_tool`, `read_attachment` 제외)이 보이면 턴 중단. agy 플러그인이 설치되어 있으면 경고(플러그인 훅 차단 여부는 미확인).
- 의존성: `@anthropic-ai/claude-agent-sdk`, `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod`, `cc-session-io`.
  가능하면 저수준 MCP `Server`로 Pi 도구의 JSON Schema를 변환 없이 노출(안 되면 TypeBox→zod 변환).

## 확인된 CLI 동작 (2026-12-04, claude 2.1.332 / agy 1.5.22)

- `claude -p --tools ""` → `init.tools: []`.
- `claude --permission-mode dontAsk --allowedTools "mcp__x__*"` → x 서버만 허용, 나머지 자동 거부.
- agy 에이전트 `tools: []` → 남는 기본 도구는 `call_mcp_tool`, `list_resources`, `read_resource`, `manage_task`(작업 시작 불가). 파일 쓰기 실패 확인.
- agy `init` 이벤트의 `tools` 목록은 실제로 모델에게 주어지는 도구와 다름(무시할 것).
- agy는 실행마다 stdio MCP 서버를 새로 띄우고 환경변수를 물려줌.
- agy MCP 호출 기본 시간 제한 180초. 서버별 `timeoutSeconds`로 연장 가능.
- agy SIGTERM → `finished_reason: "interrupted"`로 종료하고 대화 저장. `--conversation`으로 이어가기 가능.
- agy 입력은 텍스트만. 이미지는 MCP 도구 결과(`{type:"image"}`)로만 전달됨.
- agy 헤드리스 모드는 허용 규칙이 없으면 MCP 호출을 자동 거부. `--settings`의 `permissions.allow`는 해당 실행에만 적용.
- agy `usage`는 대화 누적값. 턴마다 새 프로세스로 이어가도 프롬프트 캐시가 맞음.
- agy `--model`은 표시 이름을 받음(예: `"Gemini 4 Carbon (Low)"`).
- agy 장기 실행 입력 형식: `--print= --input-format stream-json`, `{"event":"user","message":{"role":"user","content":"..."}}`.
- Claude in-process MCP 호출의 `params._meta["claudecode/toolUseId"]`에 `tool_use` ID가 들어옴 → 결과를 ID로 정확히 매칭.
- 저수준 MCP `Server` 핸들러로 Pi 도구의 JSON Schema를 변환 없이 노출 가능(zod 변환 불필요).
- Claude Code는 첫 도구를 메시지가 끝나기 전에 실행 시작하고, 한 메시지의 여러 도구를 순서대로 실행함 → 먼저 도착한 Pi 결과는 ID별로 보관.
- Pi는 도구 실행 중 중단되면 내용 없는 `aborted` 어시스턴트 메시지를 스스로 기록함 → 이어가기 판단에서 건너뜀.
