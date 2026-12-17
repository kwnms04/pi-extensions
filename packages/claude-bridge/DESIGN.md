# claude-bridge 설계

> **변경 이력:** 초기 단일 패키지(`pi-bridge`) 설계에 포함됐던 agy 프로바이더(Gemini 모델 등록, agy 중계 서버·소켓)는 Antigravity가 Pi 프롬프트를 429로 거부하는 문제로 폐기되었다. 현재 모노레포에서 `claude-bridge`는 Claude 전용 Pi 프로바이더(`bridge`)만 담당하며, agy 위임은 [`../delegate-neon/specs/neon-delegation.md`](../delegate-neon/specs/neon-delegation.md)의 `delegate-neon`(격리 위임 엔진)과 `subagent`(`subagent` 도구 및 내장 `neon` 에이전트) 패키지로 분리되었다.

Pi의 프로바이더(`bridge`)로 로컬에 로그인된 `claude` CLI를 제공한다.
`claude` CLI는 모델 호출 통로로만 쓰며, CLI 내장 도구와 사용자 설정은 모두 차단한다. 모델이 보는 도구는 인프로세스 MCP 서버로 노출한 Pi 도구뿐이다.
브리지는 OAuth 토큰을 직접 다루지 않는다. 개인용(`"private": true`, `pi install <로컬 경로>`).

참고 구현: `@vanillagreen/pi-claude-bridge` 5.0.7 (MIT).

## 구조

```
Pi ──streamSimple──▶ bridge provider (ClaudeBridge)
 ▲                     └─ ClaudeEngine: Agent SDK query() ── in-process MCP (`bridge`, Pi 도구)
 └── Pi가 도구 실행 ◀── 대기 중인 MCP 호출 (claudecode/toolUseId로 매칭) ────────────────────┘
```

도구 왕복: 모델이 도구를 부르면 `CallToolRequestSchema` 핸들러가 `params._meta["claudecode/toolUseId"]` 기준으로 대기하고, Pi 메시지를 `stopReason: "toolUse"`로 끝낸다.
Pi가 도구를 실행해 결과와 함께 `streamSimple`을 다시 부르면, `continueQuery()`가 대기 중인 MCP 호출에 결과를 전달해 같은 `query()` 안에서 다음 응답을 이어간다. 결과와 함께 전달된 사용자 메시지(steering)는 실행 중인 입력 스트림(`AsyncQueue`)에 합류시킨다.

## 결정 사항

| # | 주제 | 결정 |
|---|---|---|
| 1 | 패키지 | 모노레포 내 독립 워크스페이스 패키지(`packages/claude-bridge`), Claude 전용 |
| 2 | Claude 엔진 | Agent SDK `query()` + 저수준 인프로세스 MCP 서버(`McpServer`) |
| 3 | Provider & 모델 | `bridge` 하나(`api: "pi-bridge"`). 초기 등록은 Pi 내장 `anthropic` 카탈로그(또는 캐시된 동적 모델 목록), 비용 0 |
| 4 | 동적 모델 갱신 | `fetchModels`로 Pi의 live `anthropic` 카탈로그와 `probeClaudeModels()`(`supportedModels()`)를 병합(`mergeClaudeModels`)해 `cachedModels`에 보관. `claudeExe`가 바뀌면 캐시 무효화, 갱신 실패 시 기존 목록 유지 |
| 5 | Effort 매핑 | `EFFORTS`는 `low`, `medium`, `high`, `xhigh`, `max`. 모델의 `thinkingLevelMap`에서 `null`이거나 미지원인 레벨(예: `minimal`)은 걸러내 전송하지 않음. 우선순위: `modelEffortOverrides`(`<id>` → `bridge/<id>` → `*`) > `forceEffort` > 매핑된 Pi thinking level. `effort`가 결정될 때만 `extraArgs: { "thinking-display": "summarized" }`를 함께 전달 |
| 6 | 시스템 프롬프트 | Pi 시스템 프롬프트로 교체(`systemPrompt: getCurrentSystemPrompt(context.messages)`) |
| 7 | CLI 설정 격리 | `tools: []`, `disallowedTools: DISALLOWED_BUILTIN_TOOLS`, `allowedTools: ["mcp__bridge__*"]`, `permissionMode: "dontAsk"`, `strictMcpConfig: true`, `settingSources: []`, `ENABLE_CLAUDEAI_MCP_SERVERS=0`, `DISABLE_AUTO_COMPACT=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. 외부 Anthropic 환경변수(`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`)는 기본 제거하고 `config.env`를 그 위에 덮어씀(빈 문자열은 제거) |
| 8 | 히스토리 동기화 | `planTurn()`이 `cursor`, 콘텐츠 해시 지문(`fingerprint`), 직전 턴의 `assistantIds`·`toolCallIds`를 검증해 `resume` / `fresh` / `replay` / `nothing` 결정. 히스토리 어긋남·포크 시 텍스트 대화록 리플레이(`HISTORY_PREAMBLE` + `<transcript>`)로 새 세션 시작(`cc-session-io` 미사용) |
| 9 | 세션 영속화 | Pi 세션 커스텀 엔트리(`pi-bridge`)에 `{ piSessionId, claude }` 기록. 격리 위반 또는 어시스턴트 응답 없이 실패한 턴은 저장하지 않음. 포크 세션에서는 부모 엔진 세션을 복원하지 않음 |
| 10 | 중단·취소 수명주기 | Esc(`options.signal` abort) → `interrupt()`. `session_start`(세션 전환 시), `agent_end`, `session_shutdown`, 이전 쿼리가 열린 채 새 메시지가 도착한 경우 모두 진행 중인 쿼리를 취소(`cancel()` / `interrupt()`)해 잔여 MCP 대기를 정리 |
| 11 | 일회성 요청 | `cacheRetention === "none"` 또는 `disableContinuation`이면 도구 없이 `persistSession: false`, `maxTurns: 1`로 실행(세션 미변경) |
| 12 | 설정 | `~/.pi/agent/claude-bridge.json` (또는 `$PI_CODING_AGENT_DIR/claude-bridge.json`) + 신뢰된 프로젝트의 `.pi/claude-bridge.json` + 환경변수. `/bridge`, `/bridge refresh` 명령 |
| 13 | 배포 | 개인용, `"private": true` |
| 14 | 테스트 | 가짜 Agent SDK `query()`와 실제 인프로세스 MCP 서버를 연결한 단위 테스트(`npm test -w claude-bridge`) |

## 세부 사항

- **동적 모델 프로브 (`probeClaudeModels`)**: 빈 입력 스트림으로 턴을 실행하지 않고 컨트롤 채널만 열어 `probe.supportedModels()`를 호출한다(타임아웃 3초, `tools: []`, `strictMcpConfig: true`, `settingSources: []`, `persistSession: false`, `settings: { disableAllHooks: true }`, 종료 시 `probe.close()`). `mergeClaudeModels()`는 `claude-*` 모델만 반영하며, 기존 카탈로그에 없는 모델은 같은 패밀리의 가장 가까운 버전(없으면 가장 작은 카탈로그 항목)의 컨텍스트/토큰 한도를 상속하고 `supportedEffortLevels`를 `thinkingLevelMap`으로 변환한다.
- **콘텐츠 해시 지문 (`fingerprint`)**: Pi가 매 호출마다 메시지를 깊은 복사하므로, `pi-convert.ts`의 `fingerprint()`는 각 메시지의 `role`, `timestamp`, `JSON.stringify(content)`를 SHA-256으로 해시해 앞 32자 hex를 비교한다.
- **세션 영속화 가드**:
  - 최종 어시스턴트 메시지 완료(`message_stop`, `toolUse` 아님) 시 `message_end` 직전에 `recordSession()`을 호출하고, `message_end`에서 `bridge` 프로바이더 어시스턴트 메시지일 때만 `persist()`한다.
  - `consume()`의 `finally` 블록은 `active.sessionId && !active.violated && (!resultError || active.assistantIds.length > 0)` 조건을 만족할 때만 세션을 기록한다.
  - `--resume`이 `no conversation found` / `session ... not found` 오류로 실패하면 저장된 세션을 비워 다음 턴에 리플레이로 복구한다.
  - `session_start`의 `reason`이 `"new"` 또는 `"fork"`이면 `reset()`으로 세션을 비우며, `restore()`도 `e.data.piSessionId === id`가 일치하는 엔트리만 복원한다.
- **격리 안전장치**: `system/init` 이벤트의 `tools`에 `mcp__bridge__*` 외의 도구가 포함되거나, `content_block_start`에서 비-Pi `tool_use`가 감지되면 `violation()`으로 즉시 턴을 중단하고 세션 저장을 차단한다.
- **도구 인자 오류 처리**: `TurnWriter.closeToolCall()`은 스트리밍된 도구 인자가 유효한 JSON 객체가 아니면 `argumentsError`를 기록한다.
- **로그인 확인 (`hasClaudeCredentials`)**: 자격 증명 내용은 읽지 않고 존재 여부만 확인한다(환경변수 토큰, Bedrock/Vertex/Foundry 스위치, `~/.claude/.credentials.json`, `settings.json`의 `apiKeyHelper`, macOS 로그인 키체인 가정). `/bridge` 상태 조회는 `claude auth status` JSON에서 비식별 필드(`loggedIn`, `authMethod`)만 사용한다.
- **디버그 로그**: `BRIDGE_DEBUG=1` 또는 `"debug": true`일 때만 `~/.pi/agent/claude-bridge/debug.log`(권한 `0600`, 디렉터리 `0700`)에 기록한다.
- **런타임 의존성**: `@anthropic-ai/claude-agent-sdk`, `@modelcontextprotocol/sdk` 두 개만 사용한다(`@anthropic-ai/sdk`, `zod`, `cc-session-io`는 제거됨). 저수준 MCP `Server` 핸들러(`ListToolsRequestSchema`, `CallToolRequestSchema`)로 Pi 도구의 JSON Schema를 변환 없이 그대로 노출한다.

## 확인된 CLI 동작 (claude 2.1.332 기준)

- `claude -p --tools ""` → `init.tools: []`.
- `claude --permission-mode dontAsk --allowedTools "mcp__bridge__*"` → `bridge` MCP 서버만 허용, 나머지 자동 거부.
- Claude in-process MCP 호출의 `params._meta["claudecode/toolUseId"]`에 `tool_use` ID가 들어옴 → 결과를 ID로 정확히 매칭.
- 저수준 MCP `Server` 핸들러로 Pi 도구의 JSON Schema를 변환 없이 노출 가능(`zod` 변환 불필요).
- Claude Code는 첫 도구를 메시지가 끝나기 전에 실행 시작하고, 한 메시지의 여러 도구를 순서대로 실행함 → 먼저 도착한 Pi 결과는 ID별로 `results` 맵에 보관.
- Pi는 도구 실행 중 중단되면 내용 없는 `aborted` 어시스턴트 메시지를 스스로 기록함 → `planTurn()`의 `isEmptyFailure()`로 이어가기 판단에서 건너뜀.
