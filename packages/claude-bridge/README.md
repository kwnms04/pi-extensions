# claude-bridge

로그인된 로컬 `claude` CLI를 Pi 코딩 에이전트(`pi-coding-agent`)의 모델 프로바이더(`bridge`)로 제공하는 개인 확장 프로그램입니다.

- Claude Agent SDK(`query()`)를 통해 로컬 `claude` CLI로 턴을 실행합니다(OAuth 토큰을 직접 다루지 않음).
- Claude CLI 내장 도구와 사용자 설정을 차단하고, 인프로세스 MCP 서버를 통해 **Pi의 도구만** 노출합니다.
- Pi 세션마다 Claude 세션 ID를 저장·복원해 대화를 이어가며, 포크나 히스토리 불일치 시 대화록을 재구성(replay)합니다.

## 요구 사항

- Node.js `>= 22.19.0`
- Pi (`@earendil-works/pi-coding-agent`)
- 로컬에 설치·로그인된 `claude` CLI

## 설치

```bash
# 전체 모노레포 Git 설치 (권장)
pi install ssh://git@github.com/kwnms04/pi-extensions.git

# 또는 로컬 클론에서 개별 설치
npm install
pi install /path/to/pi-extension/packages/claude-bridge
```

## 슬래시 명령

- `/bridge`: 설정 파일 출처, `claude` CLI 경로·버전·로그인 상태, 등록된 모델 수를 표시합니다.
- `/bridge refresh`: 설정을 다시 불러오고 모델 프로바이더를 재등록한 뒤, 로그인된 Claude Code의 지원 모델 목록을 새로고침합니다.

## 설정

아래 우선순위로 병합됩니다(아래일수록 우선순위가 높음).

1. 기본값
2. 전역 설정: `~/.pi/agent/claude-bridge.json` (또는 `$PI_CODING_AGENT_DIR/claude-bridge.json`)
3. 프로젝트 설정: 신뢰된 프로젝트의 `.pi/claude-bridge.json`
4. 환경변수

### 설정 파일 예시 (`claude-bridge.json`)

```json
{
  "enabled": true,
  "executable": "",
  "fastMode": false,
  "forceEffort": null,
  "modelEffortOverrides": {
    "claude-opus-4-6": "high"
  },
  "env": {},
  "debug": false
}
```

- 자식 `claude` 프로세스에는 셸에 설정된 `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`이 기본적으로 제거되어 구독 로그인을 사용합니다.
- `env`에 문자열 키-값을 지정하면 기본 제거 이후 덮어씁니다(예: 프록시 지정). 빈 문자열(`""`)은 해당 환경변수를 제거합니다.

### 환경변수

| 변수 | 설명 |
|---|---|
| `BRIDGE_CLAUDE_ENABLED` | 프로바이더 활성화 여부 (`true`/`false`) |
| `BRIDGE_CLAUDE_EXECUTABLE` | `claude` CLI 경로 지정 |
| `BRIDGE_CLAUDE_FAST_MODE` | Claude fast mode 활성화 여부 (`true`/`false`) |
| `BRIDGE_FORCE_EFFORT` | 모든 요청의 기본 `effort` 덮어쓰기 (`low`, `medium`, `high`, `xhigh`, `max`) |
| `BRIDGE_DEBUG` | 디버그 로그 출력 (`~/.pi/agent/claude-bridge/debug.log`) |

## 테스트

```bash
npm test -w claude-bridge
# 로컬에 로그인된 claude CLI로 수동 스모크 테스트 실행 (짧은 2턴)
npm run test:smoke -w claude-bridge
```

## 라이선스

MIT
