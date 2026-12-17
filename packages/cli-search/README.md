# cli-search

로컬에 로그인된 `claude` CLI를 비대화형 print 모드로 격리 실행해 웹 검색 원시 결과(제목·스니펫·출처 URL)를 돌려주는 Pi 확장 프로그램입니다.

`claude_search` Pi 도구를 등록합니다.

## 특징

- **`claude_search`**: `claude -p`를 빈 임시 작업 디렉터리에서 실행합니다. `--safe-mode`, `--tools WebSearch`, `--allowedTools WebSearch`, `--permission-mode dontAsk`, `--permission-prompts none`, `--strict-mcp-config`, `--setting-sources ""`, `--disable-slash-commands`, `--no-session-persistence`, `--no-chrome`, `--output-format json`, `--json-schema`로 웹 검색 외 도구·MCP·훅·사용자 설정을 차단하고 구조화된 검색 결과만 수집합니다. 중첩 실행 충돌 방지를 위해 `CLAUDECODE`, `CLAUDE_AGENT_SDK_VERSION` 등 브리지/SDK 환경변수를 제거합니다.
- **원시 검색 결과 포맷**: 모델이 종합 답변을 작성하지 않고 검색 결과의 제목·스니펫·출처 URL·게시일(확인된 경우)을 `pi-web-access` 스타일(`**Provider:** claude`, 항목별 `# <title> <snippet>` / `Source:` / `Published:`, 하단 번호 매김 `**Sources:**`)로 정리해 반환합니다.
- **검증·중복 제거·제한**: `http(s)` URL 검증 및 정규화 기반 중복 제거, 잘못된 항목 제외, `numResults`(기본 5, 최대 10) 상한 및 최대 12,000자 출력 제한을 적용합니다. 구조화 JSON 파싱에 실패하면 에러 대신 원문 텍스트를 잘라 반환합니다.
- **오류·중단 처리**: CLI 미설치, 미로그인, 비정상 종료, 타임아웃(프로세스 종료), 사용자 취소(`AbortSignal`)를 처리합니다. 자격 증명이나 `.env` 파일은 읽거나 출력하지 않습니다.
- **동적 활성화**: `session_start` 시 `cli-search.json`의 `enabled`가 `false`이거나 `claude` CLI 실행 파일을 찾지 못하면 도구를 자동으로 비활성화합니다.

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
pi install /path/to/pi-extension/packages/cli-search
```

## 도구

- `claude_search`: `{ query: string, numResults?: number, timeoutSec?: number }`
  - `query`: 검색어
  - `numResults`: 반환할 최대 검색 결과 수 (기본값 `5`, 최대 `10`)
  - `timeoutSec`: 실행 타임아웃(초, 선택)

`executionMode: "parallel"`로 등록되어 병렬 호출이 가능합니다.

### 출력 형식 예시

```markdown
**Provider:** claude

# <title> <short snippet>
Source: <site> — <title> (<url>)
Published: <date>

---

**Sources:**
1. <site> — <title>
   <url>
```

## 설정

아래 우선순위로 병합됩니다(아래일수록 우선순위가 높음).

1. 기본값
2. 전역 설정: `~/.pi/agent/cli-search.json` (또는 `$PI_CODING_AGENT_DIR/cli-search.json`)
3. 프로젝트 설정: 신뢰된 프로젝트의 `.pi/cli-search.json`
4. 환경변수

### 설정 파일 예시 (`cli-search.json`)

```json
{
  "enabled": true,
  "claudeModel": "haiku",
  "timeoutSec": 60,
  "debug": false
}
```

- `claudeModel`을 `null`이나 빈 문자열(`""`)로 두면 `--model` 플래그를 생략해 `claude` CLI의 기본 모델을 사용합니다.
- `claudeExecutable`로 실행 파일 경로를 직접 지정할 수도 있습니다.

### 환경변수

| 변수 | 설명 |
|---|---|
| `CLI_SEARCH_ENABLED` | 확장 활성화 여부 (`true`/`false`) |
| `CLI_SEARCH_CLAUDE_EXECUTABLE` | `claude` CLI 경로 지정 |
| `CLI_SEARCH_CLAUDE_MODEL` | `claude_search` 모델 지정 (빈 문자열이면 기본값 사용) |
| `CLI_SEARCH_TIMEOUT_SEC` | 기본 타임아웃(초) |
| `CLI_SEARCH_DEBUG` | 디버그 로그 출력 (`~/.pi/agent/cli-search/debug.log`) |

## 테스트

```bash
npm run test --workspace=cli-search
```

## 라이선스

MIT
