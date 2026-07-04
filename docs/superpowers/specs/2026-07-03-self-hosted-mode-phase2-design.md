# Spec: `self-hosted` 모드 Phase 2 — `hostdoc setup --install`이 Caddy 설치·구동 자동

- **Issue**: [#41](https://github.com/jkas2016/hostdoc/issues/41)
- **Date**: 2026-07-03
- **Branch**: `feat/41-self-hosted-mode` (Phase 1과 동일 PR)
- **Scope**: Phase 2 (웹서버 자동 설치·구동·서비스 등록). Phase 1(MVP, 기존 웹서버 가정)은
  [별도 spec](2026-07-03-self-hosted-mode-design.md)으로 완료됨. Phase 3(NAS/Windows/DDNS)는 별도 spec.

## Problem

Phase 1은 `self-hosted` 모드를 추가해 로컬 웹서버가 서빙하는 디렉토리에 발행하고 내 호스트/공인
IP 기반 지속 링크를 반환한다. 단 **웹서버가 이미 있다고 가정**한다 — `hostdoc setup --serve-root`는
config 저장 + 수동 설정 스니펫 출력까지만 하고(`src/commands/setup-selfhosted.ts`), 실제 설치·구동은
하지 않는다.

AWS 계정도 없고 **웹서버도 없는** 사용자(집 PC/NAS만 있는)는 스니펫을 손으로 적용해야 한다. Phase 2는
`hostdoc setup --serve-root <p> --install`로 **Caddy 정적 바이너리를 설치하고, Caddyfile을 기록하고,
OS 서비스로 등록해 재부팅 후에도 서빙이 유지**되게 한다. `hostdoc deprovision`이 이를 되돌린다.

## Goal

`hostdoc setup --serve-root <p> --install`이:
1. Caddy를 확보(PATH에 있으면 재사용, 없으면 공식 다운로드 서비스에서 플랫폼 감지 다운로드)하고,
2. `_meta` 차단·index rewrite·(도메인 시)auto-HTTPS를 담은 Caddyfile을 안정 경로에 기록하고,
3. OS 시스템 서비스(macOS launchd LaunchDaemon / Linux systemd unit)로 등록·구동해 재부팅 생존시키고,
4. 보안/노출 경고를 출력한다.

`hostdoc deprovision`(self-hosted 모드 감지 시)이 **서비스를 중지·해제**하고 서비스 파일·Caddyfile을
제거한다(발행 파일·바이너리는 보존). 기존 `s3-website`·`cloudfront`·Phase 1 동작·테스트는 무회귀.
CI는 AWS 크레덴셜·Terraform·실네트워크·root 없이 그대로 통과.

## Key Insight (왜 변경이 감당 가능한가)

1. **I/O 경계가 좁다.** 자동 설치가 하는 부작용은 정확히 세 종류 — 바이너리 **다운로드**(네트워크),
   파일 **기록**(서비스 파일/Caddyfile/chmod), 서비스 **제어**(launchctl/systemctl) — 이고 모두 얇은
   경계 함수 뒤로 격리 가능하다. `terraform.ts`가 `execFileSync`로 shell-out하는 것과 동형이다.
2. **Caddyfile 생성기는 이미 있다.** Phase 1 `caddySnippet`(`src/lib/snippet.ts`)이 `_meta` 차단·
   index rewrite·디렉토리 리스팅 off·(도메인 site address 시)Caddy auto-HTTPS를 이미 인코딩한다.
   Phase 2는 이 출력을 **실제 파일로 기록만** 한다 — 새 Caddyfile 생성기가 필요 없다.
3. **모드 파생이 라우팅을 공짜로 준다.** `deprovision`은 `resolveConfig`로 모드를 파생해 self-hosted면
   서비스 teardown, 그 외면 terraform destroy로 분기한다 — config에 상태를 저장하지 않는다.
4. **setup `--install`은 가산적이다.** 플래그 없는 `setup --serve-root`는 Phase 1 동작(스니펫만) 그대로.
   `--install`을 명시할 때만 다운로드·서비스가 돈다 — "기존 웹서버 가정"(Phase 1) vs "웹서버 없음 →
   자동 설치"(Phase 2)의 두 사용자 의도를 명시적으로 가른다.
5. **순수/부작용 분리가 CI를 지킨다.** 플랫폼 감지·서비스 파일 생성은 순수 함수(유닛 테스트), 다운로드·
   파일 기록·서비스 제어는 주입 가능한 `run`/`fetch` 뒤(fake 주입) — CI는 네트워크·root 없이 통과한다.

## Decisions

### 플랫폼 감지 (신규 `src/lib/platform.ts`, 순수)

- `detectPlatform(): { os: "darwin" | "linux"; arch: "amd64" | "arm64" }` — `process.platform`/
  `process.arch`를 Caddy 명명으로 매핑. `win32` 등 미지원 → **명확한 "Phase 3에서 지원 예정" 에러**
  (조용히 무시하지 않음).
- `caddyDownloadUrl(plat): string` — Caddy 공식 다운로드 서비스 URL 생성.
  **구현 시 공식 문서로 정확한 엔드포인트·쿼리 형식 검증 후 확정**(추측 금지).

### 서비스 파일 생성기 (신규 `src/lib/service.ts`, 순수)

- `launchdPlist(opts): string` — macOS LaunchDaemon plist. `ProgramArguments = [caddyBin, "run",
  "--config", caddyfilePath]`, `RunAtLoad=true`, `KeepAlive=true`(재부팅·크래시 생존).
- `systemdUnit(opts): string` — Linux systemd unit. `ExecStart=<caddyBin> run --config <caddyfilePath>`,
  `AmbientCapabilities=CAP_NET_BIND_SERVICE`(비-root 프로세스가 80/443 바인딩), `Restart=on-failure`,
  `[Install] WantedBy=multi-user.target`(부팅 시 시작).
- 서비스 식별자·설치 경로 상수: 라벨 `com.hostdoc.caddy`(plist) / `hostdoc-caddy.service`(systemd);
  설치 경로 `/Library/LaunchDaemons/com.hostdoc.caddy.plist` / `/etc/systemd/system/hostdoc-caddy.service`.
  **정확한 지시자·경로 관례는 구현 시 공식 문서로 검증 후 확정.**

### Caddyfile 기록 (`src/lib/snippet.ts` 재사용)

- Phase 2는 `caddySnippet(opts)` 출력을 안정 경로(예: `<serveRoot>/../Caddyfile` 또는
  `~/.config/hostdoc/Caddyfile` — 구현 시 확정)에 기록하고, 서비스가 `--config`로 이 경로를 참조한다.
- **새 Caddyfile 생성기를 만들지 않는다** — `caddySnippet`이 `_meta` 차단·index rewrite·리스팅 off·
  (도메인 site address 시)auto-HTTPS를 이미 인코딩(= `infra/index-rewrite.js` 패리티).

### 설치/제어 I/O 경계 (신규 `src/lib/installer.ts`)

`terraform.ts`와 동형의 얇은 부작용 경계. **주입 가능한 명령 러너**(기본 `execFileSync`)와 global
`fetch`를 받아 테스트에서 fake를 주입 → 실제 실행·네트워크 0.

- `downloadCaddy(...)` — PATH에 `caddy`가 있으면 **재사용(스킵)**. 없으면 `caddyDownloadUrl`에서
  fetch → `/usr/local/bin/caddy`에 기록 → `chmod +x`. 이미 대상 경로에 있으면 스킵(idempotent).
- `installService({ os, caddyBin, caddyfilePath })` — 서비스 파일(plist/unit)을 특권 경로에 기록 →
  `launchctl load`(또는 `bootstrap`) / `systemctl daemon-reload && systemctl enable --now`. **root
  필요**.
- `removeService({ os })` — `launchctl unload`/`systemctl disable --now` → 서비스 파일·Caddyfile 제거.
  serveRoot 내용·Caddy 바이너리는 건드리지 않는다.

### 커맨드·CLI (`setup` 확장 + `deprovision` 라우팅)

- **`setup --install` (가산적, `src/commands/setup-selfhosted.ts` 확장):**
  - `hostdoc setup --serve-root <p>` → **Phase 1 그대로**(config + 스니펫 출력).
  - `hostdoc setup --serve-root <p> --install [--host <h>] [--port <p>]` → Caddy 확보 → Caddyfile
    기록 → 서비스 설치·구동 → 상태·보안 경고 출력.
  - **nginx는 자동설치 대상 아님**: `--nginx` 또는 nginx 감지 + `--install`이면 스니펫만 출력하고
    "nginx는 단일 정적 바이너리가 아니라 수동 설정 필요" 안내(자동설치는 Caddy 전용).
- **권한 분기(시스템 서비스):** 비특권 작업(다운로드→`/usr/local/bin`, config 저장)은 유저로 수행.
  서비스 등록(특권 경로 기록 + `launchctl`/`systemctl`)은 root 필요 → **root이 아니면 실행하려던
  정확한 `sudo …` 명령을 출력하고 그 단계에서 중단**(사용자가 sudo로 재실행). terraform apply
  프롬프트가 human gate인 것과 대칭 — hostdoc이 임의로 sudo를 삼키지 않는다.
- **`deprovision` 모드 라우팅(`src/commands/deprovision.ts` 확장):** `resolveConfig`로 모드 파생 →
  `self-hosted`면 `removeService`(서비스 중지·해제 + 서비스 파일·Caddyfile 제거, serveRoot·바이너리
  보존), 그 외는 기존 terraform destroy. "mode는 파생, 저장 안 함" 유지.

## Non-goals (Phase 2)

- **nginx 자동 설치·서비스 관리.** nginx는 단일 정적 바이너리가 아니므로 스니펫 수동 유지(Phase 1).
- **Windows 서비스 / Synology·QNAP NAS 패키징.** Phase 3. `platform.ts`가 명확한 에러로 안내.
- **포트포워딩/방화벽/공유기 설정 자동화.** 네트워크 노출은 사용자 책임 — 경고·안내만(Phase 1과 동일).
- **deprovision이 발행 파일·바이너리 삭제.** 서비스 중지·해제만. serveRoot 내용·Caddy 바이너리는 보존.
- **hostdoc이 sudo를 임의 실행.** 특권 단계는 정확한 명령 출력 후 사용자가 실행(human gate).
- **DDNS 자동 갱신 클라이언트.** Phase 3.
- 기존 `s3-website`·`cloudfront`·Phase 1 동작 변경(모두 무회귀 전제).

## Testing (무네트워크·무root·무실서비스)

**무회귀**: 기존 AWS-mock 테스트 + Phase 1 self-hosted 테스트 전부 통과. setup `--install`은 가산적,
deprovision은 모드 분기로만 추가 → 기존 경로 불변.

신규 테스트(테스트 먼저, 전부 fake runner/fetch 주입):
- `platform.test.ts` — `detectPlatform` 매핑(darwin/linux × amd64/arm64), `caddyDownloadUrl` 형식,
  `win32` → throw.
- `service.test.ts` — `launchdPlist`/`systemdUnit` 내용에 `caddy run --config`·`RunAtLoad`/`KeepAlive`·
  `WantedBy=multi-user.target`·`CAP_NET_BIND_SERVICE` 포함.
- `installer.test.ts` — 주입 runner + fetch mock으로: `downloadCaddy`(PATH 재사용 스킵 / 다운로드+chmod),
  `installService`(올바른 파일 기록 + enable/start 커맨드 발행), `removeService`(disable/stop + 파일 제거).
  실제 exec·네트워크 0.
- `setup-selfhosted.test.ts`(확장) — `--install`이 installer를 올바른 인자로 호출(fake), 비설치는 스니펫
  유지, nginx+`--install`은 스니펫만 + 안내.
- `deprovision.test.ts`(확장) — self-hosted 모드 → `removeService`(fake) 라우팅, cloud 모드 → terraform
  (기존 경로).

## Acceptance criteria

- [ ] `hostdoc setup --serve-root <p> --install`이 Caddy를 확보(재사용/다운로드)하고 Caddyfile을 기록하고
      시스템 서비스로 등록·구동하며, 재부팅 후에도 서빙이 유지된다.
- [ ] root이 아니면 서비스 등록 단계에서 실행하려던 정확한 `sudo` 명령을 출력하고 중단한다(임의 sudo 실행 X).
- [ ] `--nginx`/nginx 감지 + `--install`이면 스니펫만 출력하고 nginx 수동 설정을 안내한다.
- [ ] `hostdoc deprovision`이 self-hosted 모드를 감지해 서비스를 중지·해제하고 서비스 파일·Caddyfile을
      제거하되, serveRoot 발행 파일과 Caddy 바이너리는 보존한다.
- [ ] 미지원 플랫폼(Windows)에서 `--install`이 "Phase 3에서 지원 예정" 명확 에러를 낸다.
- [ ] Caddy가 서빙하는 사이트에서 `/_meta/…`(및 `/_*`) 접근이 차단되고, 트레일링슬래시/확장자 없는 경로에
      `index.html`이 서빙되며, 도메인 호스트 시 auto-HTTPS가 적용된다.
- [ ] 기존 `s3-website`·`cloudfront`·Phase 1 self-hosted 테스트가 전부 통과. CI는 AWS·Terraform·네트워크·
      root 없이 그대로 통과.

## Risks

| Risk | Mitigation |
|---|---|
| Caddy 다운로드 URL·서비스 지시자 추측 오류 | 구현 시 **공식 문서로 검증 후 확정**. 설계는 구조만 고정(CLAUDE.md/메모리 원칙) |
| 80/443 바인딩 권한 | 시스템 서비스로 등록(재부팅 생존). root 아니면 정확한 sudo 명령 출력·중단(human gate). Linux는 `CAP_NET_BIND_SERVICE` |
| CI가 다운로드·root·실서비스 못 씀 | 모든 I/O를 주입 `run`/`fetch` 경계 뒤로 격리 → 순수 생성기만 유닛 테스트. `terraform.ts`와 동형 |
| 미지원 플랫폼(Windows/NAS) | `platform.ts`가 "Phase 3" 명확 에러. 조용히 잘못된 바이너리 받지 않음 |
| 자동 설치가 집 머신을 외부 노출 | 관리 디렉토리만 서빙 + 리스팅 off + `_meta` 차단(Phase 1) + setup 시 보안 경고. 포트포워딩/방화벽은 사용자 책임으로 문서화 |
| setup `--install`이 Phase 1 동작에 회귀 | `--install`은 가산적 — 플래그 없으면 Phase 1 스니펫 경로 그대로 |
| deprovision이 잘못된 인프라를 지움 | `resolveConfig` 모드 파생으로 라우팅. self-hosted는 서비스만, cloud는 terraform — 서로 침범 안 함 |

## References

- Phase 1: [2026-07-03-self-hosted-mode-design.md](2026-07-03-self-hosted-mode-design.md),
  [plan](../plans/2026-07-03-self-hosted-mode.md)
- 확장 지점: `src/commands/setup-selfhosted.ts`(setup `--install`), `src/commands/deprovision.ts`(모드
  라우팅), `src/lib/snippet.ts`(`caddySnippet` 재사용), `src/lib/which.ts`(`onPath` 재사용),
  `src/lib/terraform.ts`(shell-out 경계 패턴 원본), `src/index.ts`(CLI 배선)
- `infra/index-rewrite.js` — `_meta` 보호·index rewrite 패리티 원본
- CLAUDE.md — "Two hosting modes, one code path" / 모드 파생 규칙 / `infra/` 로컬 전용 프로비저닝
- Issue [#41](https://github.com/jkas2016/hostdoc/issues/41) — Phase 2 태스크: Caddy 다운로드·설치 · Caddyfile
  생성기 · 구동+OS 서비스 등록 · 보안 경고
- 브레인스토밍 확정(2026-07-03): 플랫폼=macOS+Linux · 권한=시스템 서비스+명시 sudo 분기 · deprovision=서비스만
