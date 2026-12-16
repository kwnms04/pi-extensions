# delegate-neon

Pi 코딩 에이전트(`pi-coding-agent`)의 지휘 모델(예: Claude Opus)이 조사·구현 작업을 로컬에 로그인된 `agy`(Antigravity) CLI의 Gemini 4 Neon에게 위임하기 위한 엔진과 `agy` 연동 관리 명령(`/neon`)을 제공하는 개인 확장 프로그램입니다.

> 이 패키지는 도구를 등록하지 않습니다. 위임은 [`subagent`](../subagent/README.md) 도구로 하며, 범용 위임은 내장 `neon` 에이전트(`{ agent: "neon", task: "..." }`)를 씁니다. 예전 `delegate_neon` 도구는 이것으로 대체되었습니다.

`agy` 내장 도구와 사용자 커스터마이징(스킬·규칙·플러그인·훅)을 차단하고, 실행 단위 MCP 브리지를 통해 **Pi가 제공하는 도구만** `ctx.executeTool()`로 실행합니다.

## 요구 사항

- Node.js `>= 22.19.0`
- Pi (`@earendil-works/pi-coding-agent`)
- 로컬에 설치·로그인된 `agy` CLI

## 설치 및 빌드

```bash
# 모노레포 루트에서 실행
npm install
npm run build -w delegate-neon
pi install /path/to/pi-extension/packages/delegate-neon
```

설치 후 Pi 안에서 `/neon install`을 한 번 실행해 `agy` 전역 설정(`~/.gemini/config/mcp_config.json`의 `pi-neon` 중계 서버와 `agents/pi-neon-worker/agent.md`)을 등록합니다.

- 확장 로드만으로는 `~/.gemini/config/mcp_config.json`을 자동으로 수정하지 않습니다.
- 등록된 `pi-neon` MCP 중계기는 위임 실행 중(환경변수로 임시 Unix 소켓·토큰이 넘어올 때)에만 도구를 노출하며, 일반 `agy` 사용 시에는 도구 0개로 비활성 상태입니다.
- 제거하려면 Pi에서 `/neon uninstall`을 실행합니다(다른 MCP 서버 항목은 보존).

## 위임 실행 동작

격리 및 동작 특징:
- 최근 Pi 도구 호출 단계와 경과 시간을 실시간 표시합니다.
- 전용 작업자 에이전트(`pi-neon-worker`)는 빈 본문(`agy` 기본 프롬프트 유지로 429 회피)에 `tools: []`, `agents: []`, `skills: []`, `rules: []`, `inheritCustomizations: false`, `inheritMcp: true`를 적용합니다.
- 실행마다 `--settings`로 `allow: ["mcp(pi-neon/*)"]`와 `deny: ["read(*)", "write_file(*)", "command(*)", "read_url(*)", ...타 사용자 MCP 서버]`를 넘겨 `agy` 내장 동작과 타 MCP 서버 실행을 차단합니다(`--dangerously-skip-permissions` 미사용, 사용자 `settings.json` 미수정).
- 위임 완료 또는 중단 시 Neon의 최종 보고와 함께 Pi 브리지가 직접 관찰한 수정 파일 목록, 실행 명령과 성패, 사용 토큰, `thread` ID를 요약해 돌려줍니다(최대 약 2만 자).

## 슬래시 명령

- `/neon`: 설정 파일 출처, `agy` CLI 경로·버전·모델 목록 상태, `agy` 연동 설치 상태를 표시합니다.
- `/neon install`: `~/.gemini/config/mcp_config.json`에 `pi-neon` 중계 서버를 등록하고 `pi-neon-worker` 에이전트를 생성/갱신합니다.
- `/neon uninstall`: `pi-neon` MCP 항목과 `pi-neon-worker` 에이전트를 제거합니다.
- `/neon refresh`: 설정 파일과 `agy` 모델 목록을 다시 불러옵니다.

## 설정

아래 우선순위로 병합됩니다(아래일수록 우선순위가 높음).

1. 기본값
2. 전역 설정: `~/.pi/agent/neon.json` (또는 `$PI_CODING_AGENT_DIR/neon.json`)
3. 프로젝트 설정: 신뢰된 프로젝트의 `.pi/neon.json`
4. 환경변수

### 설정 파일 예시 (`neon.json`)

```json
{
  "enabled": true,
  "executable": "",
  "model": "gemini-4-neon",
  "effort": "high",
  "timeoutMin": null,
  "debug": false
}
```

### 환경변수

| 변수 | 설명 |
|---|---|
| `NEON_ENABLED` | 위임 엔진 활성화 여부 (`true`/`false`) |
| `NEON_AGY_EXECUTABLE` | `agy` CLI 경로 지정 |
| `NEON_AGY_CONFIG_DIR` | agy 설정 디렉터리 경로 (기본값: `~/.gemini/config`) |
| `NEON_MODEL` | 사용할 모델 ID (기본값: `gemini-4-neon`) |
| `NEON_EFFORT` | 기본 생각 수준 (`low`, `medium`, `high`, `xhigh`, `max`) |
| `NEON_DEBUG` | 디버그 로그 출력 (`~/.pi/agent/delegate-neon/debug.log`) |

## 테스트 및 격리 점검

```bash
npm test -w delegate-neon           # 타입 검사 + 단위 테스트 (MCP shim/브리지 포함)
npm run build -w delegate-neon      # index.js + mcp-shim.js 번들 빌드
npm run check:neon -w delegate-neon # 실제 agy CLI + Pi 도구 격리/429 통합 점검
```

## 라이선스

MIT
