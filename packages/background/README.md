# background

긴 셸 명령(빌드, 패키지 설치, 전체 테스트, 서버, 워처 등)을 백그라운드에서 실행하고 종료 시 자동으로 알림을 보내는 경량 Pi 확장 프로그램입니다.

## 특징

- **Pi 기본 셸 백엔드 사용**: `createLocalBashOperations`와 Pi 설정(`shellPath`, `shellCommandPrefix`)을 그대로 사용하며, Python 출력 버퍼링을 막기 위해 `export PYTHONUNBUFFERED=1;`을 앞에 붙여 실행합니다.
- **즉시 반환 & 자동 종료 알림**: `bg_run`은 작업 ID(`bg1`, `bg2`, ...)와 로그 경로를 바로 반환합니다. 작업이 끝나거나 실행에 실패하면 종료 코드, 경과 시간, 마지막 20줄 로그를 `background-job` 메시지(`deliverAs: "steer"`, `triggerTurn: true`)로 자동 전달합니다.
- **로그 파일 저장**: 모든 표준 출력/에러는 `<tmpdir>/pi-bg/<pid>-<id>.log`에 기록되며, `bg_status`로 언제든 tail을 조회할 수 있습니다.
- **순차 실행(`sequential`)**: `bg_run`은 같은 응답의 파일 편집이 끝난 뒤에 시작되어 수정된 코드 기준으로 실행됩니다.
- **상태 위젯 & 슬래시 명령**: 실행 중인 작업을 상단 위젯(`background-jobs`)으로 표시하며 `/bg`, `/bg kill <id>`로 조회·중단할 수 있습니다. 세션 종료(`session_shutdown`) 시 실행 중인 작업을 모두 중단합니다.

## 설치

```bash
# 전체 모노레포 Git 설치 (권장)
pi install ssh://git@github.com/kwnms04/pi-extensions.git

# 또는 로컬 클론에서 개별 설치
npm install
pi install /path/to/pi-extension/packages/background
```

## 도구 (`bg_run`, `bg_status`, `bg_kill`)

### `bg_run`

- **파라미터**: `{ command: string, name?: string, cwd?: string }`
- 백그라운드 작업을 시작하고 즉시 작업 ID와 로그 경로를 반환합니다.
- 다른 작업을 기다리기 위한 타이머 용도의 선행 `sleep <n>` 명령은 거부합니다.

### `bg_status`

- **파라미터**: `{ id?: string, lines?: number }`
- `id` 생략 시 모든 작업을 한 줄씩 요약(`bg1 [running] <이름> · 1m02s`)합니다.
- `id` 지정 시 해당 작업의 요약, 로그 경로, 마지막 `lines`(기본 20)줄을 반환합니다. 알 수 없는 ID는 오류(`isError`)로 반환합니다.

### `bg_kill`

- **파라미터**: `{ id: string }`
- 실행 중인 작업을 중단(`AbortController.abort()`)하고 상태를 `stopped`로 전환합니다. 사용자가 중단한 작업은 종료 알림을 보내지 않습니다.

## 슬래시 명령

- `/bg`: 등록된 백그라운드 작업 목록을 알림으로 표시합니다.
- `/bg <id>`: 특정 작업의 상태와 로그 tail을 표시합니다.
- `/bg kill <id>`: 실행 중인 작업을 중단합니다(`kill` 및 실행 중 작업 ID 자동완성 지원).

## 테스트

```bash
npm test -w background
```

## 라이선스

MIT
