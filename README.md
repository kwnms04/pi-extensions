# pi-extensions

개인용 Pi 코딩 에이전트(`pi-coding-agent`) 익스텐션 모노레포입니다.

각 익스텐션은 `packages/<이름>` 아래에 독립된 npm 워크스페이스 패키지로 격리되어 있으며, 자체 `package.json`(런타임 의존성, `pi.extensions`), 설정 파일, 슬래시 명령, 테스트, 문서를 가집니다. Pi가 TypeScript 진입점(`src/index.ts`)을 직접 로드하므로 별도 빌드 없이 Git URL로 바로 설치·업데이트할 수 있습니다.

## 패키지 목록

| 패키지 | 경로 | 설정 / 명령 | 설명 |
|---|---|---|---|
| `claude-bridge` | [packages/claude-bridge](packages/claude-bridge/README.md) | `claude-bridge.json` / `/bridge` | 로그인된 `claude` CLI 기반 Pi 프로바이더(`bridge`) |
| `cli-search` | [packages/cli-search](packages/cli-search/README.md) | `cli-search.json` | 로그인된 `claude`·`agy` CLI print 모드 격리 실행 기반 웹 검색 도구(`claude_search`, `agy_search`) |
| `delegate-neon` | [packages/delegate-neon](packages/delegate-neon/README.md) | `neon.json` / `/neon` | `agy`의 Gemini 4 Neon 위임 엔진(격리 실행 + Pi 도구 브리지)과 `agy` 연동 설치 명령. 도구는 등록하지 않음 |
| `subagent` | [packages/subagent](packages/subagent/README.md) | `.pi/agents/*.md` / `/subagents` | `delegate-neon` 엔진 기반 서브에이전트 단일·병렬 실행 도구(`subagent`, 내장 `neon` 에이전트 포함) |

## 요구 사항

- Node.js `>= 22.19.0`
- Pi (`@earendil-works/pi-coding-agent`)

## 설치 및 업데이트

Git 원격 저장소에서 바로 설치하면 별도 빌드 없이 `packages/*/src/index.ts`가 로드되며, 이후 `pi update`로 최신 커밋을 받을 수 있습니다.

```bash
# Git SSH로 전체 일괄 설치 (private 저장소는 ssh-agent에 키 등록 필요)
pi install ssh://git@github.com/kwnms04/pi-extensions.git

# 업데이트
pi update
```

로컬 클론으로 개발·설치하는 경우에도 루트 경로 일괄 설치 또는 개별 패키지 설치 중 한 방식을 선택합니다(중복 방지를 위해 한 방식만 사용).

```bash
npm install

# 전체 일괄 설치 (packages/*/src/index.ts 자동 로드)
pi install /path/to/pi-extension

# 또는 필요한 패키지만 개별 설치
pi install /path/to/pi-extension/packages/claude-bridge
pi install /path/to/pi-extension/packages/cli-search
pi install /path/to/pi-extension/packages/delegate-neon
pi install /path/to/pi-extension/packages/subagent
```

## 테스트

```bash
npm test                               # 전체 타입 검사 + 단위 테스트
npm test -w claude-bridge              # 특정 패키지 테스트
npm test -w cli-search
npm test -w delegate-neon
npm test -w subagent
npm run check:neon                     # delegate-neon 실제 agy CLI 격리 점검
```

## 새 익스텐션 추가 방법

1. `packages/<새-익스텐션>` 디렉터리를 만들고 `package.json`, `tsconfig.json`, `src/index.ts`를 추가합니다.
   - `package.json`에 `"type": "module"`, `"private": true`, `"pi": { "extensions": ["./src/index.ts"] }`와 해당 익스텐션 전용 `dependencies`, `test` 스크립트를 정의합니다.
   - `tsconfig.json`은 `{ "extends": "../../tsconfig.base.json", "include": ["src", "tests"] }`로 공통 설정을 상속합니다.
2. 루트에서 `npm install`을 실행해 워크스페이스를 연결합니다.
3. 루트로 일괄 설치한 경우 바로 자동 인식되며, 개별 설치를 쓰는 경우 `pi install /path/to/pi-extension/packages/<새-익스텐션>`으로 등록합니다.

## 라이선스

MIT
