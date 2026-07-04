# Spec: `self-hosted` 모드 Phase 3 — Windows 서비스 통합 (`setup --install`이 Windows에서 Caddy를 부팅 생존 서비스로 등록)

- **Issue**: [#41](https://github.com/jkas2016/hostdoc/issues/41)
- **Date**: 2026-07-04
- **Branch**: `feat/41-self-hosted-mode` (Phase 1·2와 동일 PR)
- **Scope**: Phase 3의 **Windows 서비스 통합만**. NAS 패키징(Synology/QNAP)·DDNS 자동 갱신 헬퍼는
  별도 spec으로 분리. Phase 1(MVP)·Phase 2(macOS launchd / Linux systemd 자동 설치)는 각각
  [별도](2026-07-03-self-hosted-mode-design.md) [spec](2026-07-03-self-hosted-mode-phase2-design.md)으로
  완료됨.

## Problem

Phase 2는 `hostdoc setup --serve-root <p> --install`로 Caddy 정적 바이너리를 확보하고 Caddyfile을
기록한 뒤 **OS 시스템 서비스**(macOS launchd LaunchDaemon / Linux systemd unit)로 등록해 재부팅 후에도
서빙을 유지한다. 단 `src/lib/platform.ts`의 `detectPlatform`은 **`win32`에서 명확한 에러를 던지며
Phase 3로 미룬다** — Windows 사용자는 `--install`을 쓸 수 없고 수동 스니펫만 받는다.

집 PC가 Windows인 사용자가 상당수다. Phase 3는 `--install`을 Windows까지 확장해 macOS·Linux와 동일한
"publish → 지속 링크" 자동화(설치·부팅 생존·`deprovision` 되돌리기)를 제공한다.

핵심 걸림돌은 Windows에 launchd/systemd 대응물이 없다는 점이다. 그리고 **Caddy는 네이티브 Windows
서비스 스텁이 없다** — 이슈 [caddyserver/caddy#4670](https://github.com/caddyserver/caddy/issues/4670)의
PR #4790이 병합되지 않고 닫혔다. 즉 `caddy.exe run`은 Windows 서비스 제어 관리자(SCM) 프로토콜에
응답하지 않으므로, `sc.exe create … binPath="caddy.exe run"`로 감싼 서비스는 시작 직후 SCM 타임아웃
(error 1053)으로 죽을 실질적 위험이 있다. 그래서 Caddy 공식 문서([running](https://caddyserver.com/docs/running))와
커뮤니티는 **WinSW 래퍼**를 권장한다.

## Goal

Windows(x64)에서 `hostdoc setup --serve-root <p> --install`이:
1. Caddy(`caddy.exe`)를 확보(PATH 재사용 / 공식 다운로드)하고,
2. **WinSW 래퍼 바이너리**(`caddy-service.exe`)를 확보하고,
3. `_meta` 차단·index rewrite·(도메인 시)auto-HTTPS를 담은 Caddyfile과 `caddy-service.xml`을 안정
   경로에 기록하고,
4. WinSW로 Windows 서비스를 등록·구동해 **재부팅 생존**시키고(관리자 권한 필요),
5. 보안/노출 경고를 출력한다.

`hostdoc deprovision`(self-hosted 감지 시)이 Windows에서 **서비스를 중지·해제**하고 `caddy-service.xml`·
Caddyfile을 제거한다(발행 파일·`caddy.exe`·WinSW 바이너리는 보존). 관리자가 아니면 특권 단계는
**정확한 명령을 출력하고 중단** — 사용자가 관리자 PowerShell에서 재실행(Unix의 sudo human-gate와 대칭).

기존 `s3-website`·`cloudfront`·Phase 1·2(macOS/Linux) 동작·테스트는 **무회귀**. CI(Linux)는 AWS·
Terraform·네트워크·관리자 없이 그대로 통과.

## Key Insight (왜 변경이 감당 가능한가)

1. **I/O 경계는 Phase 2와 동형이다.** Windows 자동 설치의 부작용도 정확히 세 종류 — 바이너리
   **다운로드**(caddy + WinSW), 파일 **기록**(xml/Caddyfile), 서비스 **제어**(`caddy-service.exe
   install/start/uninstall`) — 이고 모두 Phase 2가 이미 만든 주입 가능한 `run`/`fetch`/파일 seam
   (`installer.ts`의 `Deps`) 뒤에 격리된다. 새 경계 패턴이 필요 없다.
2. **Caddyfile 생성기는 그대로 재사용된다.** Phase 1 `caddySnippet`(`src/lib/snippet.ts`)이 `_meta`
   차단·index rewrite·리스팅 off·auto-HTTPS를 이미 인코딩한다. Windows도 같은 Caddyfile을 참조한다 —
   `caddySnippet`은 무수정(동결 파일).
3. **모드 파생이 라우팅을 공짜로 준다.** `deprovision`은 `resolveConfig`로 self-hosted를 파생해
   서비스 teardown으로 분기한다(Phase 2). Windows는 그 분기 안에서 플랫폼만 갈린다.
4. **`--install`은 여전히 가산적이다.** 플래그 없는 `setup --serve-root`는 Phase 1 스니펫 경로 그대로.
   Windows에서 달라지는 것은 `--install`이 던지던 에러가 실제 설치로 바뀌는 것뿐.
5. **순수/부작용 분리가 CI를 지킨다.** 플랫폼 감지·서비스 파일 생성(`winswXml`)은 순수 함수(유닛
   테스트), 다운로드·기록·서비스 제어는 주입 seam 뒤 — Linux CI가 `plat`를 명시 주입해 Windows 경로를
   무네트워크·무관리자로 검증한다.

## Decisions

### 플랫폼 감지 (`src/lib/platform.ts`, 순수)

- `Platform["os"]`에 `"windows"`를 추가: `"darwin" | "linux" | "windows"`.
- `detectPlatform`: `win32` → **더 이상 throw 안 함**, `os = "windows"`. arch 매핑(`x64`→`amd64`,
  `arm64`→`arm64`)은 유지.
- `caddyDownloadUrl`은 이미 `os`/`arch`를 보간하므로 로직 무변경 — `?os=windows&arch=amd64`가
  `caddy.exe`를 반환한다. **구현 시 Caddy 공식 다운로드 API로 Windows 응답이 단일 `.exe`(아카이브
  아님)임을 확정.**
- 신규 `winswDownloadUrl(plat): string` — WinSW는 Caddy API가 아니라 **GitHub 릴리스 자산**이다.
  `https://github.com/winsw/winsw/releases/download/<version>/WinSW-x64.exe` 형식. **WinSW v2.x로 버전
  핀** — v2.x는 .NET Framework 4.6.1 대상이며 Windows 10/11에 기본 탑재(별도 .NET 런타임 설치 불필요),
  Caddy 공식 `caddy-service.xml` 예시도 v2.x 기준이다. **구현 시 정확한 v2.x 버전·자산명(x64/arm64
  존재 여부)을 공식 릴리스로 확정**(추측 금지 — Phase 2가 caddy API를 구현 시 확정한 것과 동형).

### 서비스 정의 생성기 (`src/lib/service.ts`, 순수)

- 신규 `winswXml(opts): string` — Caddy 공식 문서의 `caddy-service.xml` 구조를 따른다:
  - `<id>hostdoc-caddy</id>`, `<name>`/`<description>`,
  - **절대경로** `<executable>…\caddy.exe</executable>`(`%BASE%` 대신 절대경로 → PATH 재사용 caddy도
    지원),
  - `<arguments>run --config …\Caddyfile</arguments>`(macOS/Linux 생성기와 동일하게 hostdoc Caddyfile을
    `--config`로 참조),
  - roll-by-time 로그 블록(`<log mode="roll-by-time"><pattern>yyyy-MM-dd</pattern></log>`).
- 서비스 식별자 상수 신규: `WINSW_ID = "hostdoc-caddy"`(기존 `LAUNCHD_LABEL`/`SYSTEMD_UNIT`과 대칭).
- `launchdPlist`/`systemdUnit`는 **무변경**.

### 설치/제어 I/O 경계 (`src/lib/installer.ts`)

Windows는 Unix의 "스테이징 → 특권 시스템 경로 복사 → launchctl/systemctl"과 **구조가 다르다**. WinSW
모델 = **서비스 디렉토리 하나**에 `caddy.exe` + `caddy-service.exe`(WinSW) + `caddy-service.xml`을 두고,
`caddy-service.exe install`이 그 자리에서 서비스를 등록한다(시스템 경로 복사 단계 없음).

- 신규 `serviceDir(plat): string` — windows: `join(dirname(configPath()), "service")`. WinSW 관련 세 파일
  (`caddy.exe`·`caddy-service.exe`·`caddy-service.xml`)이 여기 산다. (Unix 경로 헬퍼 `stagedServicePath`/
  `systemServicePath`는 Windows 분기에서 호출되지 않는다.)
- `caddyBinDest()` windows 분기 → `join(serviceDir(win), "caddy.exe")`(Phase 2의 `homedir/.local/bin/caddy`는
  `.exe` 확장자·단일 서비스 디렉토리 모델과 맞지 않으므로 Windows는 serviceDir에 `.exe`로 기록). Caddyfile은
  기존 `caddyfilePath()`(config 디렉토리) 그대로 — WinSW `--config` 절대경로가 참조하므로 co-locate 불필요.
- 신규 `winswBinDest(): string` — `join(serviceDir(win), "caddy-service.exe")`.
- 신규 `downloadWinsw(d): Promise<{ path; reused }>` — `downloadCaddy`와 동형. 대상 경로에 이미 있으면
  스킵(idempotent), 없으면 `winswDownloadUrl`에서 fetch → `caddy-service.exe`로 기록. 주입 `fetchFn`/
  파일 seam 그대로. (Windows 실행 권한은 chmod 불필요 — `.exe`.)
- `writeServiceFile` windows 분기 → `winswXml(...)`을 `join(serviceDir, "caddy-service.xml")`에 기록.
- `installService` windows 분기 → `run(winswExe, ["install"])` 후 `run(winswExe, ["start"])`. **관리자 필요.**
- `removeService` windows 분기 → `run(winswExe, ["stop"])`(미실행 시 무시) → `run(winswExe, ["uninstall"])`
  → `caddy-service.xml`·Caddyfile 제거. **`caddy.exe`·WinSW 바이너리는 보존**(Unix가 caddy 바이너리를
  보존하는 것과 패리티). **관리자 필요.**
- **권한 게이팅.** Windows엔 `sudo`가 없고 `process.getuid`도 undefined(현 `isRoot()`는 Windows에서 항상
  false). 신규 `isPrivileged(plat, deps): boolean` — windows는 주입 `run`으로 `net session`(관리자만
  exit 0)을 프로브해 판정, 그 외는 기존 `isRoot()`(getuid). **부작용 전에** 게이트. 프로브 러너는 주입
  가능 → 테스트에서 fake.

### 권한 아웃컴 개명 (플랫폼 중립)

Windows에선 "sudo"·"root"가 틀린 표현이다. 다음을 개명한다(동결 4파일 무관, Phase 2 self-hosted 커맨드·
테스트만 소폭 수정):

- 아웃컴 종류 `needs-root` → `needs-privilege`.
- 필드 `sudoCommands` → `privilegedCommands`.
- 명령 생성기 `sudoInstallCommands`/`sudoRemoveCommands` → `privilegedInstallCommands`/
  `privilegedRemoveCommands`(내부에서 plat 분기: Unix는 `sudo …` 접두, Windows는 접두 없이
  `…\caddy-service.exe install`·`start` / `stop`·`uninstall`).
- CLI(`src/index.ts`) 헤더를 플랫폼별로: Unix `"Run these as root to register/remove the … service:"` /
  Windows `"Open an elevated (Administrator) PowerShell and run:"`. (플랫폼 판정은 아웃컴에 이미 있는
  `plat` 또는 `process.platform`으로.)

### 커맨드·CLI (`setup --install` + `deprovision` 확장)

- **`runInstallSelfHosted`**(`src/commands/setup-selfhosted.ts`): `detectPlatform()`이 win32에서 더 이상
  throw하지 않으므로 Windows도 흐름에 진입한다. Windows 분기:
  1. Caddyfile 기록(Phase 1 `caddySnippet` 재사용),
  2. `downloadCaddy`(→`caddy.exe`) + `downloadWinsw`(→`caddy-service.exe`),
  3. `writeServiceFile`(→`caddy-service.xml`),
  4. `isPrivileged` → 관리자면 `installService`, 아니면 `needs-privilege` 아웃컴 + `privilegedInstallCommands`.
  - nginx 선택 시 스니펫 폴백은 기존과 동일(자동설치는 Caddy 전용).
- **`runDeprovisionSelfHosted`**(`src/commands/deprovision-selfhosted.ts`): Windows 분기 → 사용자 소유
  파일(`caddy-service.xml`·Caddyfile) 제거, `isPrivileged` → 관리자면 `removeService`, 아니면
  `needs-privilege` + `privilegedRemoveCommands`.

## Non-goals (Phase 3 Windows)

- **NAS 패키징(Synology/QNAP)·DDNS 자동 갱신 클라이언트.** Phase 3의 별도 spec(이 문서 범위 밖).
- **`sc.exe`/scheduled-task 방식.** WinSW로 확정(SCM 미구현으로 `sc.exe`는 error 1053 위험, scheduled task는
  공식 문서 밖). 브레인스토밍에서 배제됨.
- **nginx 자동 설치.** Phase 2와 동일 — 스니펫 수동 유지.
- **포트포워딩/방화벽/공유기 설정 자동화.** 네트워크 노출은 사용자 책임 — 경고·안내만.
- **deprovision이 발행 파일·바이너리 삭제.** 서비스 중지·해제만. serveRoot·`caddy.exe`·WinSW는 보존.
- **hostdoc이 관리자 권한을 임의 상승(UAC 자동 트리거).** 특권 단계는 정확한 명령 출력 후 사용자가
  관리자 셸에서 실행(human gate).
- **Windows arm64 확실 지원.** 1차는 **x64(amd64)**. arm64는 WinSW v2/Caddy의 arm64 자산 존재를 구현 시
  공식 확인 후 결정 — 있으면 지원, 없으면 x64 에뮬레이션(Windows-on-ARM은 x64 실행 가능) 또는 명확한 에러.
- 기존 `s3-website`·`cloudfront`·Phase 1·2 동작 변경(모두 무회귀 전제).

## Testing (무네트워크·무관리자·무실서비스, Linux CI에서 `plat` 명시 주입)

**무회귀**: 기존 AWS-mock + Phase 1·2 self-hosted 테스트(286개) 전부 통과. Windows는 가산적 분기 —
기존 macOS/Linux 경로 불변.

신규/확장 테스트(테스트 먼저, 전부 fake runner/fetch 주입):
- `platform.test.ts`(확장) — `detectPlatform("win32", …)` → `{ os: "windows", arch }`(**throw 안 함**),
  `winswDownloadUrl` 형식, `caddyDownloadUrl` windows 형식.
- `service.test.ts`(확장) — `winswXml`이 `<executable>`·`caddy.exe`·`run --config`·`<id>hostdoc-caddy</id>`·
  로그 블록을 포함.
- `installer.test.ts`(확장) — `plat={os:"windows"}` 주입으로: `downloadWinsw`(대상 존재 시 스킵 / 없으면
  fetch+기록), `installService`(`caddy-service.exe install`+`start` 발행), `removeService`(`stop`+`uninstall`+
  xml·Caddyfile 제거, 바이너리 보존), `isPrivileged`(주입 `net session` 프로브 exit 0/비0), `privileged*Commands`
  windows(**sudo 접두 없음**). 실제 exec·네트워크 0.
- `setup-selfhosted.test.ts`(확장) — windows plat에서 `--install`이 caddy+WinSW 다운로드·xml 기록·
  `needs-privilege` 아웃컴(비관리자, fake)·`installed`(관리자, fake)를 올바른 인자로 수행. Unix 경로·개명
  필드(`privilegedCommands`) 무회귀.
- `deprovision-selfhosted.test.ts`(확장) — windows 라우팅(xml·Caddyfile 제거 + `needs-privilege`/`removed`).

## Acceptance criteria

- [ ] Windows(x64)에서 `hostdoc setup --serve-root <p> --install`이 `caddy.exe`와 WinSW를 확보하고
      Caddyfile·`caddy-service.xml`을 기록하고 WinSW로 Windows 서비스를 등록·구동하며, 재부팅 후에도
      서빙이 유지된다.
- [ ] 관리자가 아니면 서비스 등록 단계에서 실행하려던 정확한 명령을 출력하고 중단한다("관리자 PowerShell에서
      실행" 안내, 임의 권한 상승 없음).
- [ ] `--nginx`/nginx 감지 + `--install`이면 스니펫만 출력하고 nginx 수동 설정을 안내한다(Phase 2와 동일).
- [ ] `hostdoc deprovision`이 Windows self-hosted를 감지해 서비스를 중지·해제하고 `caddy-service.xml`·
      Caddyfile을 제거하되, serveRoot 발행 파일·`caddy.exe`·WinSW 바이너리는 보존한다.
- [ ] Caddy가 서빙하는 사이트에서 `/_meta/…`(및 `/_*`) 접근이 차단되고, 트레일링슬래시/확장자 없는 경로에
      `index.html`이 서빙되며, 도메인 호스트 시 auto-HTTPS가 적용된다(Phase 1·2 패리티, Caddyfile 재사용).
- [ ] 기존 `s3-website`·`cloudfront`·Phase 1·2(macOS/Linux) 테스트가 전부 통과. CI는 AWS·Terraform·
      네트워크·관리자 없이 그대로 통과.

## Risks

| Risk | Mitigation |
|---|---|
| `sc.exe`로 감싼 `caddy run`이 SCM 미응답(error 1053) | **WinSW 래퍼로 확정**(공식 권장). caddy는 SCM 스텁 미구현(PR #4790 미병합) — 검증됨 |
| WinSW 버전·자산명·.NET 의존 추측 오류 | **v2.x 핀**(net461 = Windows 10/11 기본). 정확한 버전·자산명은 구현 시 공식 릴리스로 확정(추측 금지) |
| Windows 관리자 권한 게이팅 | 부작용 전 `net session` 프로브로 판정, 비관리자면 정확한 명령 출력·중단(human gate). UAC 임의 상승 안 함 |
| WinSW 두 번째 다운로드가 공급망 표면 확대 | 공식 winsw GitHub 릴리스에서 버전 핀. Phase 2 caddy 자동 다운로드와 동일한 주입 seam·신뢰 경계 |
| Windows arm64 자산 부재 | 1차 x64 확실 지원. arm64는 구현 시 자산 확인 후 지원/에뮬/명확한 에러 — 조용히 잘못된 바이너리 안 받음 |
| 개명(`sudoCommands`→`privilegedCommands`)이 Phase 2 경로에 회귀 | 순수 개명 + 플랫폼 분기, 기존 테스트가 Unix 명령 문자열을 그대로 고정 — 무회귀 검증 |
| CI가 다운로드·관리자·실서비스 못 씀 | 모든 I/O를 주입 `run`/`fetch` seam 뒤로 격리, `plat` 명시 주입 → Linux CI가 Windows 경로 검증(Phase 2와 동형) |

## References

- Phase 2: [2026-07-03-self-hosted-mode-phase2-design.md](2026-07-03-self-hosted-mode-phase2-design.md),
  [plan](../plans/2026-07-03-self-hosted-mode-phase2.md) — launchd/systemd·installer 주입 seam·권한 게이팅 원본
- 확장 지점: `src/lib/platform.ts`(win32 분기), `src/lib/service.ts`(`winswXml`), `src/lib/installer.ts`
  (`serviceDir`/`downloadWinsw`/windows 서비스 제어/`isPrivileged`/개명), `src/commands/setup-selfhosted.ts`·
  `src/commands/deprovision-selfhosted.ts`(windows 라우팅), `src/index.ts`(플랫폼별 헤더), `src/lib/which.ts`
  (이미 `.exe` 처리 — 무변경)
- `src/lib/snippet.ts`(`caddySnippet` 재사용, **동결**), `infra/index-rewrite.js`(_meta·index rewrite 패리티 원본)
- Caddy 공식: [running](https://caddyserver.com/docs/running)(Windows: sc.exe / **WinSW**, `caddy-service.xml`
  구조, "Windows services cannot be reloaded"), [caddyserver/caddy#4670](https://github.com/caddyserver/caddy/issues/4670)
  (네이티브 Windows 서비스 스텁 미병합 — WinSW 필요 근거)
- [WinSW](https://github.com/winsw/winsw) — v2.x 래퍼(net461), 릴리스 자산 `WinSW-x64.exe`
- CLAUDE.md — "Two hosting modes, one code path" / 모드 파생 규칙 / `infra/` 로컬 전용 프로비저닝
- Issue [#41](https://github.com/jkas2016/hostdoc/issues/41) — Phase 3 태스크: Windows 서비스 통합
- 브레인스토밍 확정(2026-07-04): 서비스=WinSW 래퍼 · 권한=`net session` 프로브 + 관리자 셸 명령 출력·중단 ·
  범위=x64 우선(arm64 구현 시 결정) · 개명=`privilegedCommands`(플랫폼 중립)
