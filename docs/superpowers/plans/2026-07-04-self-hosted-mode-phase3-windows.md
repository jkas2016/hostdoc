# self-hosted Phase 3 — Windows 서비스 통합 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `hostdoc setup --serve-root <p> --install`을 Windows(x64)까지 확장해 Caddy를 WinSW 래퍼로 부팅 생존 Windows 서비스로 등록하고, `deprovision`이 이를 되돌린다.

**Architecture:** Phase 2의 순수 생성기(`platform.ts`/`service.ts`) + 주입 가능한 I/O 경계(`installer.ts`의 `Deps`) 패턴을 그대로 Windows로 확장한다. Windows는 launchd/systemd 대신 **WinSW**(caddy는 네이티브 SCM 스텁이 없음)를 쓰고, 서비스 디렉토리 하나(`caddy.exe`+`caddy-service.exe`+`caddy-service.xml`)에서 제자리 등록한다. 모든 I/O는 주입 seam 뒤에 있어 CI(Linux)는 `plat`를 명시 주입해 무네트워크·무관리자로 Windows 경로를 검증한다.

**Tech Stack:** TypeScript(ESM, relative imports는 `.js` 확장자), Node `node:*` 내장, Commander, Vitest.

## Global Constraints

- ESM: `.ts` 소스의 상대 import는 `.js` 확장자 필수 (`./service.js`).
- **동결 4파일 무수정**: `src/lib/aws.ts`·`src/lib/cloudfront.ts`·`src/lib/terraform.ts`·`src/lib/snippet.ts`. Phase 1·2 macOS/Linux·클라우드 경로 무회귀.
- 모든 신규 I/O는 `installer.ts`의 주입 `Deps`(`run`/`fetchFn`/`writeFile`/`exists`/`isAdmin` 등) 뒤로 격리 — 테스트는 실제 exec·네트워크 0.
- 테스트는 `plat`를 **명시 인자로 주입**(Linux CI에서 Windows 분기 검증). 경로 단언은 구분자에 의존하지 말고 `/caddy\.exe$/`류 regex로.
- 상수(검증 완료, 추측 금지): WinSW 핀 버전 `v2.12.0`, 자산 `WinSW-x64.exe`(v2.x는 x64/x86만 — arm64 없음, Windows-on-ARM은 x64 에뮬). Caddy Windows 다운로드는 단일 `.exe`(`Content-Type: application/octet-stream`).
- 서비스 식별자: WinSW `<id>` = `hostdoc-caddy` (기존 `LAUNCHD_LABEL`/`SYSTEMD_UNIT`과 대칭).
- 명령: `npm test`(vitest, AWS mock) · `npm run typecheck`(tsgo) · `npm run build`(tsc). CI는 AWS·Terraform·네트워크·관리자 없이 통과 유지.
- 커밋 신원은 리포 기존값(`yeonigi <whdusdlr2015@gmail.com>`). 커밋 메시지 말미에 `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.

---

## File Structure

- `src/lib/platform.ts` (수정) — `Platform.os`에 `"windows"` 추가, `detectPlatform` win32 분기(throw 제거), 신규 `winswDownloadUrl` + `WINSW_VERSION`.
- `src/lib/service.ts` (수정) — 신규 `winswXml` + `WINSW_ID`. launchd/systemd 무변경.
- `src/lib/installer.ts` (수정) — 개명(`sudo*`→`privileged*`, `needs-root`→`needs-privilege`), 신규 Windows 헬퍼(`serviceDir`/`winswBinDest`/`caddyBinDest` win 분기/`downloadWinsw`/`isPrivileged`/`isAdmin`), 서비스 제어 함수 windows 분기.
- `src/commands/setup-selfhosted.ts` (수정) — 아웃컴 개명, Windows 라우팅(caddy+WinSW 다운로드, xml 기록, `isPrivileged` 게이트).
- `src/commands/deprovision-selfhosted.ts` (수정) — 아웃컴 개명, Windows 라우팅.
- `src/index.ts` (수정) — 아웃컴 개명 참조, 플랫폼별 특권 명령 헤더.
- 테스트(수정): `test/platform.test.ts`·`test/service.test.ts`·`test/installer.test.ts`·`test/setup-selfhosted.test.ts`·`test/deprovision-selfhosted.test.ts`.

---

## Task 1: platform.ts — Windows 감지 + WinSW 다운로드 URL

**Files:**
- Modify: `src/lib/platform.ts`
- Test: `test/platform.test.ts`

**Interfaces:**
- Consumes: 없음(리프).
- Produces: `Platform.os: "darwin" | "linux" | "windows"`; `detectPlatform(nodePlatform?, nodeArch?): Platform` (win32→`{os:"windows"}`, throw 안 함); `winswDownloadUrl(plat: Platform): string`; `WINSW_VERSION: string`. `caddyDownloadUrl` 시그니처 불변.

- [ ] **Step 1: (검증) 상수 재확인 — 추측 금지**

Run:
```bash
gh api repos/winsw/winsw/releases/tags/v2.12.0 --jq '.assets[].name' | grep -x 'WinSW-x64.exe'
curl -sIL "https://caddyserver.com/api/download?os=windows&arch=amd64" | grep -iE 'content-type|content-disposition'
```
Expected: 첫 명령이 `WinSW-x64.exe` 한 줄 출력(자산 존재 확인). 둘째가 `filename="caddy_windows_amd64.exe"` + `application/octet-stream`(단일 exe 확인). 값이 다르면 URL/버전을 실제값으로 고쳐 이후 스텝에 반영.

- [ ] **Step 2: 실패 테스트 작성** — `test/platform.test.ts`의 win32-throw 테스트를 교체하고 신규 URL 테스트 추가

기존 블록(11–16행)을 아래로 교체:
```ts
  it("maps win32 to windows (no longer throws)", () => {
    expect(detectPlatform("win32", "x64")).toEqual({ os: "windows", arch: "amd64" });
  });
  it("throws for an unsupported arch", () => {
    expect(() => detectPlatform("linux", "ia32")).toThrow(/arch/i);
  });
```
파일 상단 import에 `winswDownloadUrl` 추가:
```ts
import { detectPlatform, caddyDownloadUrl, winswDownloadUrl } from "../src/lib/platform.js";
```
`caddyDownloadUrl` describe에 windows 케이스 추가:
```ts
  it("builds a windows download URL", () => {
    expect(caddyDownloadUrl({ os: "windows", arch: "amd64" })).toBe(
      "https://caddyserver.com/api/download?os=windows&arch=amd64",
    );
  });
```
파일 끝에 신규 describe:
```ts
describe("winswDownloadUrl", () => {
  it("targets the pinned v2.x x64 asset (no arm64 build exists)", () => {
    expect(winswDownloadUrl({ os: "windows", arch: "amd64" })).toBe(
      "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe",
    );
    expect(winswDownloadUrl({ os: "windows", arch: "arm64" })).toBe(
      "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe",
    );
  });
});
```

- [ ] **Step 3: 테스트 실패 확인**

Run: `npx vitest run test/platform.test.ts`
Expected: FAIL — `winswDownloadUrl` is not a function / win32이 여전히 throw.

- [ ] **Step 4: 구현** — `src/lib/platform.ts` 전체를 아래로 교체

```ts
export interface Platform {
  os: "darwin" | "linux" | "windows";
  arch: "amd64" | "arm64";
}

/**
 * Map Node's process.platform/arch to Caddy's download naming. macOS, Linux, and
 * Windows are supported (Windows uses WinSW to register the service); other
 * platforms (NAS packaging) are deferred with a clear error rather than silently
 * picking the wrong binary.
 */
export function detectPlatform(
  nodePlatform: string = process.platform,
  nodeArch: string = process.arch,
): Platform {
  let os: Platform["os"];
  if (nodePlatform === "darwin") os = "darwin";
  else if (nodePlatform === "linux") os = "linux";
  else if (nodePlatform === "win32") os = "windows";
  else
    throw new Error(
      `Automatic install is not supported on "${nodePlatform}" yet (NAS packaging is Phase 3). ` +
        "Use `hostdoc setup --serve-root <path>` to emit a manual web-server snippet instead.",
    );

  let arch: Platform["arch"];
  if (nodeArch === "x64") arch = "amd64";
  else if (nodeArch === "arm64") arch = "arm64";
  else throw new Error(`Unsupported CPU arch "${nodeArch}" (need x64 or arm64).`);

  return { os, arch };
}

/** Caddy's official static-binary download service (returns the binary). */
export function caddyDownloadUrl(plat: Platform): string {
  return `https://caddyserver.com/api/download?os=${plat.os}&arch=${plat.arch}`;
}

/** Pinned WinSW v2.x — .NET Framework 4.6.1 build, bundled with Windows 10/11. */
export const WINSW_VERSION = "v2.12.0";

/**
 * WinSW static service wrapper (a GitHub release asset, not the Caddy API).
 * v2.x publishes only x64/x86; Windows-on-ARM runs the x64 build via emulation,
 * so we always target the x64 asset regardless of arch.
 */
export function winswDownloadUrl(_plat: Platform): string {
  return `https://github.com/winsw/winsw/releases/download/${WINSW_VERSION}/WinSW-x64.exe`;
}
```

- [ ] **Step 5: 테스트 통과 확인**

Run: `npx vitest run test/platform.test.ts`
Expected: PASS (all).

- [ ] **Step 6: 커밋**

```bash
git add src/lib/platform.ts test/platform.test.ts
git commit -m "feat: detect windows + WinSW download URL (Phase 3)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 2: service.ts — WinSW 서비스 정의 생성기

**Files:**
- Modify: `src/lib/service.ts`
- Test: `test/service.test.ts`

**Interfaces:**
- Consumes: 기존 `ServiceOpts { caddyBin: string; caddyfilePath: string }`.
- Produces: `WINSW_ID: string` (= `"hostdoc-caddy"`); `winswXml(opts: ServiceOpts): string`.

- [ ] **Step 1: 실패 테스트 작성** — `test/service.test.ts` 상단 import 확장 + 신규 describe 추가

import 교체:
```ts
import { launchdPlist, systemdUnit, winswXml, LAUNCHD_LABEL, WINSW_ID } from "../src/lib/service.js";
```
파일 끝에 추가:
```ts
describe("winswXml", () => {
  const win = {
    caddyBin: "C:\\ProgramData\\hostdoc\\service\\caddy.exe",
    caddyfilePath: "C:\\Users\\u\\AppData\\hostdoc\\Caddyfile",
  };
  const x = winswXml(win);
  it("uses the hostdoc-caddy service id", () =>
    expect(x).toContain(`<id>${WINSW_ID}</id>`));
  it("points the absolute caddy.exe as the executable", () =>
    expect(x).toContain("<executable>C:\\ProgramData\\hostdoc\\service\\caddy.exe</executable>"));
  it("runs caddy with the hostdoc Caddyfile", () =>
    expect(x).toContain("<arguments>run --config C:\\Users\\u\\AppData\\hostdoc\\Caddyfile</arguments>"));
  it("configures a roll-by-time log", () => {
    expect(x).toContain('<log mode="roll-by-time">');
    expect(x).toContain("<pattern>yyyy-MM-dd</pattern>");
  });
});
```

- [ ] **Step 2: 테스트 실패 확인**

Run: `npx vitest run test/service.test.ts`
Expected: FAIL — `winswXml` / `WINSW_ID` is not exported.

- [ ] **Step 3: 구현** — `src/lib/service.ts` 끝에 추가

파일 최상단 상수 근처(`SYSTEMD_UNIT` 다음)에:
```ts
export const WINSW_ID = "hostdoc-caddy";
```
파일 맨 끝(`launchdPlist` 다음)에:
```ts
/**
 * WinSW service definition (caddy-service.xml). Structure per Caddy's official
 * Windows service docs (caddyserver.com/docs/running). Absolute <executable> so
 * a PATH-reused caddy also works; --config points at the hostdoc Caddyfile
 * (parity with the launchd/systemd generators).
 */
export function winswXml(opts: ServiceOpts): string {
  return (
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<service>",
      `  <id>${WINSW_ID}</id>`,
      "  <name>hostdoc Caddy web server</name>",
      "  <description>hostdoc Caddy web server (https://caddyserver.com/)</description>",
      `  <executable>${opts.caddyBin}</executable>`,
      `  <arguments>run --config ${opts.caddyfilePath}</arguments>`,
      '  <log mode="roll-by-time">',
      "    <pattern>yyyy-MM-dd</pattern>",
      "  </log>",
      "</service>",
    ].join("\n") + "\n"
  );
}
```

- [ ] **Step 4: 테스트 통과 확인**

Run: `npx vitest run test/service.test.ts`
Expected: PASS (all).

- [ ] **Step 5: 커밋**

```bash
git add src/lib/service.ts test/service.test.ts
git commit -m "feat: winswXml service definition generator (Phase 3)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 3: 개명 — `sudo*`/`needs-root` → `privileged*`/`needs-privilege` (동작 불변)

플랫폼 중립 개명. **동작 변화 없음** — Windows 분기는 이후 태스크. 이 태스크가 끝나도 기존 286 테스트가 전부 green이어야 한다.

**Files:**
- Modify: `src/lib/installer.ts` (함수명), `src/commands/setup-selfhosted.ts` (아웃컴 종류/필드), `src/commands/deprovision-selfhosted.ts` (아웃컴 종류/필드), `src/index.ts` (참조)
- Test: `test/installer.test.ts`, `test/setup-selfhosted.test.ts`, `test/deprovision-selfhosted.test.ts`

**Interfaces:**
- Produces: `privilegedInstallCommands(plat?): string[]`, `privilegedRemoveCommands(plat?): string[]` (기존 `sudoInstallCommands`/`sudoRemoveCommands` 대체, 시그니처·반환 동일); 아웃컴 종류 `"needs-privilege"`, 필드 `privilegedCommands: string[]` (기존 `"needs-root"`/`sudoCommands` 대체).

- [ ] **Step 1: 테스트 개명(실패 유도)**

`test/installer.test.ts`:
- import(8–9행) `sudoInstallCommands, sudoRemoveCommands` → `privilegedInstallCommands, privilegedRemoveCommands`.
- describe `"sudo command builders"` 내부 두 호출 `sudoInstallCommands(linux)`→`privilegedInstallCommands(linux)`, `sudoRemoveCommands(linux)`→`privilegedRemoveCommands(linux)`.

`test/setup-selfhosted.test.ts`:
- `expect(out.kind).toBe("needs-root")` → `"needs-privilege"`; `if (out.kind === "needs-root")` → `"needs-privilege"`; `out.sudoCommands` → `out.privilegedCommands`.
- 테스트 제목 `"...returns sudo commands"`는 `"...returns privileged commands"`로(선택).

`test/deprovision-selfhosted.test.ts`:
- `expect(out.kind).toBe("needs-root")` → `"needs-privilege"`; `if (out.kind === "needs-root")` → `"needs-privilege"`; `out.sudoCommands` → `out.privilegedCommands` (두 곳).

- [ ] **Step 2: 테스트 실패 확인**

Run: `npx vitest run test/installer.test.ts test/setup-selfhosted.test.ts test/deprovision-selfhosted.test.ts`
Expected: FAIL — 개명된 심볼 미존재 / 아웃컴 종류 불일치.

- [ ] **Step 3: 구현 — installer.ts 함수 개명**

`src/lib/installer.ts`에서:
- `export function sudoInstallCommands(` → `export function privilegedInstallCommands(`
- `export function sudoRemoveCommands(` → `export function privilegedRemoveCommands(`
- 두 함수의 doc 코멘트 "Exact sudo commands ..." → "Exact privileged commands ..."(선택). 본문(sudo 문자열)은 **그대로**.

- [ ] **Step 4: 구현 — setup-selfhosted.ts 개명**

`src/commands/setup-selfhosted.ts`:
- import에서 `sudoInstallCommands` → `privilegedInstallCommands`.
- `InstallOutcome`의 `| { kind: "needs-root"; ...; sudoCommands: string[]; ... }` → `| { kind: "needs-privilege"; ...; privilegedCommands: string[]; ... }`.
- 반환문 `kind: "needs-root", ..., sudoCommands: sudoInstallCommands(plat),` → `kind: "needs-privilege", ..., privilegedCommands: privilegedInstallCommands(plat),`.

- [ ] **Step 5: 구현 — deprovision-selfhosted.ts 개명**

`src/commands/deprovision-selfhosted.ts`:
- import `sudoRemoveCommands` → `privilegedRemoveCommands`.
- `SelfHostedDeprovisionOutcome`의 `| { kind: "needs-root"; sudoCommands: string[] }` → `| { kind: "needs-privilege"; privilegedCommands: string[] }`.
- 반환 `{ kind: "needs-root", sudoCommands: sudoRemoveCommands() }` → `{ kind: "needs-privilege", privilegedCommands: privilegedRemoveCommands() }`.

- [ ] **Step 6: 구현 — index.ts 참조 개명**

`src/index.ts`:
- setup `--install` 블록(약 105–107행): `if (outcome.kind === "needs-root")` → `"needs-privilege"`; `for (const cmd of outcome.sudoCommands)` → `outcome.privilegedCommands`.
- deprovision 블록(약 211–213행): `if (outcome.kind === "needs-root")` → `"needs-privilege"`; `outcome.sudoCommands` → `outcome.privilegedCommands`.

- [ ] **Step 7: 전체 테스트 + 타입 통과 확인**

Run: `npm test && npm run typecheck`
Expected: PASS — 286 통과, 타입 클린(동작 불변 개명).

- [ ] **Step 8: 커밋**

```bash
git add src/lib/installer.ts src/commands/setup-selfhosted.ts src/commands/deprovision-selfhosted.ts src/index.ts test/installer.test.ts test/setup-selfhosted.test.ts test/deprovision-selfhosted.test.ts
git commit -m "refactor: rename sudo/root outcomes to platform-neutral privileged*

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 4: installer.ts — Windows 리프 헬퍼(경로·다운로드·권한 프로브)

**Files:**
- Modify: `src/lib/installer.ts`
- Test: `test/installer.test.ts`

**Interfaces:**
- Consumes: `Platform`(Task 1), `winswDownloadUrl`(Task 1).
- Produces: `Deps.isAdmin?: () => boolean`; `serviceDir(): string`; `winswBinDest(): string`; `caddyBinDest(plat?: Platform): string` (windows→serviceDir/caddy.exe); `downloadCaddy(d?, plat?)` (plat 인자 추가); `downloadWinsw(d?, plat?): Promise<{ path: string; reused: boolean }>`; `isPrivileged(plat?, d?): boolean`.

- [ ] **Step 1: 실패 테스트 작성** — `test/installer.test.ts`

상단 import에 심볼 추가:
```ts
import {
  downloadCaddy,
  downloadWinsw,
  writeServiceFile,
  installService,
  removeService,
  privilegedInstallCommands,
  privilegedRemoveCommands,
  isPrivileged,
  caddyBinDest,
  winswBinDest,
  systemServicePath,
} from "../src/lib/installer.js";
```
`const windows = { os: "windows", arch: "amd64" } as const;`를 `linux`/`darwin` 상수 옆에 추가.
`spyDeps`의 반환 객체에 `isAdmin: () => true,`를 `whichCaddy` 다음에 추가(모든 Deps 키 제공 유지).
파일 끝에 신규 describe들:
```ts
describe("windows leaf helpers", () => {
  it("caddyBinDest points at caddy.exe under the service dir (windows)", () => {
    expect(caddyBinDest(windows)).toMatch(/[\\/]service[\\/]caddy\.exe$/);
  });
  it("winswBinDest is caddy-service.exe under the service dir", () => {
    expect(winswBinDest()).toMatch(/[\\/]service[\\/]caddy-service\.exe$/);
  });
  it("caddyBinDest stays at .local/bin/caddy on linux", () => {
    expect(caddyBinDest(linux)).toMatch(/[\\/]\.local[\\/]bin[\\/]caddy$/);
  });
});

describe("downloadWinsw", () => {
  it("reuses an existing WinSW (no fetch)", async () => {
    const fetchFn = vi.fn();
    const out = await downloadWinsw({ exists: () => true, fetchFn }, windows);
    expect(out.reused).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("downloads and writes WinSW when absent", async () => {
    const written: string[] = [];
    const fetchFn = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new TextEncoder().encode("WINSW").buffer,
    })) as never;
    const out = await downloadWinsw(
      { exists: () => false, fetchFn, mkdirp: () => {}, writeFile: (p) => written.push(p) },
      windows,
    );
    expect(out.reused).toBe(false);
    expect(out.path).toMatch(/caddy-service\.exe$/);
    expect(written).toContain(out.path);
    expect(fetchFn).toHaveBeenCalledOnce();
  });
  it("throws on a non-ok WinSW response", async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 404 })) as never;
    await expect(
      downloadWinsw({ exists: () => false, fetchFn }, windows),
    ).rejects.toThrow(/404/);
  });
});

describe("isPrivileged", () => {
  it("uses the injected isAdmin probe on windows", () => {
    expect(isPrivileged(windows, { isAdmin: () => true })).toBe(true);
    expect(isPrivileged(windows, { isAdmin: () => false })).toBe(false);
  });
});
```

- [ ] **Step 2: 테스트 실패 확인**

Run: `npx vitest run test/installer.test.ts`
Expected: FAIL — `downloadWinsw`/`winswBinDest`/`isPrivileged` 미존재, `caddyBinDest` 인자 미지원.

- [ ] **Step 3: 구현 — installer.ts**

import 교체(상단):
```ts
import { detectPlatform, caddyDownloadUrl, winswDownloadUrl, type Platform } from "./platform.js";
```
`Deps` 인터페이스에 프로브 주입 추가(`whichCaddy` 다음 줄):
```ts
  isAdmin?: () => boolean;
```
`withDefaults`의 반환 객체에 기본 구현 추가(`whichCaddy` 다음):
```ts
    isAdmin: () => probeWindowsAdmin(),
```
`isRoot` 함수 근처에 프로브 + 통합 권한 판정 추가:
```ts
/** Windows admin probe: `net session` exits 0 only for an elevated session. */
function probeWindowsAdmin(): boolean {
  try {
    execFileSync("net", ["session"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** True when the current process can register a system service on this platform. */
export function isPrivileged(plat: Platform = detectPlatform(), d: Deps = {}): boolean {
  if (plat.os === "windows") return withDefaults(d).isAdmin();
  return isRoot();
}
```
`serviceDir` + `winswBinDest` 추가(경로 헬퍼 근처):
```ts
/** Windows service directory: caddy.exe + caddy-service.exe + caddy-service.xml co-located. */
export function serviceDir(): string {
  return join(dirname(configPath()), "service");
}

/** WinSW wrapper destination (renamed to caddy-service.exe per Caddy docs). */
export function winswBinDest(): string {
  return join(serviceDir(), "caddy-service.exe");
}
```
`caddyBinDest`를 plat 인지형으로 교체:
```ts
/** User-writable binary destination when Caddy is not already on PATH. */
export function caddyBinDest(plat: Platform = detectPlatform()): string {
  if (plat.os === "windows") return join(serviceDir(), "caddy.exe");
  return join(homedir(), ".local", "bin", "caddy");
}
```
`downloadCaddy`에 plat 인자 추가(대상·URL을 plat로):
```ts
export async function downloadCaddy(
  d: Deps = {},
  plat: Platform = detectPlatform(),
): Promise<{ path: string; reused: boolean }> {
  const deps = withDefaults(d);
  const existing = deps.whichCaddy();
  if (existing) return { path: existing, reused: true };
  const dest = caddyBinDest(plat);
  if (deps.exists(dest)) return { path: dest, reused: true };

  const url = caddyDownloadUrl(plat);
  const res = await deps.fetchFn(url);
  if (!res.ok) throw new Error(`Caddy download failed: HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  deps.mkdirp(dirname(dest));
  deps.writeFile(dest, buf);
  deps.chmod(dest, 0o755);
  return { path: dest, reused: false };
}

/** Download the WinSW wrapper to the service dir (skipped if already present). */
export async function downloadWinsw(
  d: Deps = {},
  plat: Platform = detectPlatform(),
): Promise<{ path: string; reused: boolean }> {
  const deps = withDefaults(d);
  const dest = winswBinDest();
  if (deps.exists(dest)) return { path: dest, reused: true };
  const res = await deps.fetchFn(winswDownloadUrl(plat));
  if (!res.ok) throw new Error(`WinSW download failed: HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  deps.mkdirp(dirname(dest));
  deps.writeFile(dest, buf);
  return { path: dest, reused: false };
}
```
(참고: windows `.exe`는 chmod 불필요 — downloadWinsw는 chmod 호출 안 함.)

- [ ] **Step 4: 테스트 통과 확인**

Run: `npx vitest run test/installer.test.ts`
Expected: PASS (기존 + 신규).

- [ ] **Step 5: 회귀 확인**

Run: `npm test && npm run typecheck`
Expected: PASS — 기존 스위트 무회귀(`downloadCaddy`의 새 plat 기본 인자가 linux/darwin에서 동일 동작).

- [ ] **Step 6: 커밋**

```bash
git add src/lib/installer.ts test/installer.test.ts
git commit -m "feat: windows install helpers (serviceDir, downloadWinsw, isPrivileged)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 5: installer.ts — Windows 서비스 제어 분기

**Files:**
- Modify: `src/lib/installer.ts`
- Test: `test/installer.test.ts`

**Interfaces:**
- Consumes: `winswXml`(Task 2), `WINSW_ID`(Task 2), `serviceDir`/`winswBinDest`(Task 4).
- Produces: `writeServiceFile`/`installService`/`removeService`/`stagedServicePath`/`privilegedInstallCommands`/`privilegedRemoveCommands`의 windows 분기(시그니처 불변).

- [ ] **Step 1: 실패 테스트 작성** — `test/installer.test.ts` 끝에 추가

```ts
describe("windows service control", () => {
  it("writeServiceFile writes caddy-service.xml into the service dir", () => {
    const written: Array<[string, string]> = [];
    writeServiceFile(
      "C:\\svc\\caddy.exe",
      { mkdirp: () => {}, writeFile: (p, data) => written.push([p, String(data)]) },
      windows,
    );
    expect(written[0][0]).toMatch(/caddy-service\.xml$/);
    expect(written[0][1]).toContain("<id>hostdoc-caddy</id>");
    expect(written[0][1]).toContain("<executable>C:\\svc\\caddy.exe</executable>");
  });

  it("installService installs + starts via WinSW (no copy step)", () => {
    const d = spyDeps();
    installService(d, windows);
    const flat = d.calls.map((c) => c.join(" "));
    expect(flat.some((c) => c.endsWith("caddy-service.exe install"))).toBe(true);
    expect(flat.some((c) => c.endsWith("caddy-service.exe start"))).toBe(true);
    expect(flat.some((c) => c.startsWith("copy "))).toBe(false);
  });

  it("removeService stops + uninstalls via WinSW", () => {
    const d = spyDeps({ exists: () => true });
    removeService(d, windows);
    const flat = d.calls.map((c) => c.join(" "));
    expect(flat.some((c) => c.endsWith("caddy-service.exe stop"))).toBe(true);
    expect(flat.some((c) => c.endsWith("caddy-service.exe uninstall"))).toBe(true);
  });

  it("privileged command builders reference WinSW without sudo (windows)", () => {
    const inst = privilegedInstallCommands(windows).join("\n");
    expect(inst).toMatch(/caddy-service\.exe" install/);
    expect(inst).toMatch(/caddy-service\.exe" start/);
    expect(inst).not.toContain("sudo");
    const rem = privilegedRemoveCommands(windows).join("\n");
    expect(rem).toMatch(/caddy-service\.exe" uninstall/);
    expect(rem).not.toContain("sudo");
  });
});
```

- [ ] **Step 2: 테스트 실패 확인**

Run: `npx vitest run test/installer.test.ts -t "windows service control"`
Expected: FAIL — windows 분기 미구현(현재 darwin/linux만).

- [ ] **Step 3: 구현 — installer.ts 서비스 제어 함수 windows 분기**

`stagedServicePath`에 windows 분기 추가(함수 맨 앞):
```ts
export function stagedServicePath(plat: Platform = detectPlatform()): string {
  if (plat.os === "windows") return join(serviceDir(), "caddy-service.xml");
  const base = dirname(configPath());
  return plat.os === "darwin"
    ? join(base, `${LAUNCHD_LABEL}.plist`)
    : join(base, `${SYSTEMD_UNIT}.service`);
}
```
`writeServiceFile` windows 분기(함수 맨 앞, `const deps` 다음):
```ts
  if (plat.os === "windows") {
    const staged = stagedServicePath(plat);
    deps.mkdirp(dirname(staged));
    deps.writeFile(staged, winswXml({ caddyBin, caddyfilePath: caddyfilePath() }));
    return;
  }
```
service.js import에 `winswXml` 추가:
```ts
import { launchdPlist, systemdUnit, winswXml, LAUNCHD_LABEL, SYSTEMD_UNIT } from "./service.js";
```
`installService` windows 분기(함수 맨 앞, `const deps` 다음):
```ts
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    deps.run(winsw, ["install"]);
    deps.run(winsw, ["start"]);
    return;
  }
```
`removeService` windows 분기(함수 맨 앞, `const deps` 다음):
```ts
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    if (deps.exists(winsw)) {
      deps.run(winsw, ["stop"]);
      deps.run(winsw, ["uninstall"]);
    }
    return;
  }
```
`privilegedInstallCommands` windows 분기(함수 맨 앞):
```ts
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    return [`"${winsw}" install`, `"${winsw}" start`];
  }
```
`privilegedRemoveCommands` windows 분기(함수 맨 앞):
```ts
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    return [`"${winsw}" stop`, `"${winsw}" uninstall`];
  }
```

- [ ] **Step 4: (검증) WinSW stop 멱등성 확인**

Run:
```bash
gh api repos/winsw/winsw/releases/tags/v2.12.0 --jq '.body' | grep -iE "stop|uninstall|idempot" | head
```
목적: WinSW v2 `stop`이 이미 멈춘 서비스에서 비정상 종료하는지 확인. 릴리스 노트로 불명확하면 [WinSW 커맨드 문서](https://github.com/winsw/winsw/blob/v2.12.0/docs/cli-commands.md)를 확인. 만약 `stop`이 stopped 상태에서 에러를 내면, `removeService`/`privilegedRemoveCommands`의 windows 분기에서 `stop`을 빼고 `uninstall`만 사용(WinSW uninstall이 실행 중이면 먼저 stop)하도록 수정하고 테스트의 `stop` 단언도 제거. (기본 계획은 stop+uninstall.)

- [ ] **Step 5: 테스트 통과 확인**

Run: `npx vitest run test/installer.test.ts`
Expected: PASS (Step 4 결정 반영).

- [ ] **Step 6: 회귀 + 타입 확인**

Run: `npm test && npm run typecheck`
Expected: PASS — darwin/linux 서비스 제어 무회귀.

- [ ] **Step 7: 커밋**

```bash
git add src/lib/installer.ts test/installer.test.ts
git commit -m "feat: windows service control via WinSW (install/start/stop/uninstall)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 6: 커맨드 + CLI — Windows 라우팅 & 플랫폼별 헤더

**Files:**
- Modify: `src/commands/setup-selfhosted.ts`, `src/commands/deprovision-selfhosted.ts`, `src/index.ts`
- Test: `test/setup-selfhosted.test.ts`, `test/deprovision-selfhosted.test.ts`

**Interfaces:**
- Consumes: `isPrivileged`(Task 4), `downloadWinsw`(Task 4), `downloadCaddy(d, plat)`(Task 4), `writeServiceFile/installService/removeService/privileged*Commands`(Task 5).
- Produces: `runInstallSelfHosted`/`runDeprovisionSelfHosted`가 windows에서 올바른 seam 호출. 아웃컴 종류/필드 불변(Task 3).

- [ ] **Step 1: 실패 테스트 작성** — `test/setup-selfhosted.test.ts`

`runInstallSelfHosted` describe 끝에 windows 케이스 추가:
```ts
  it("windows non-admin install downloads caddy + WinSW and returns privileged commands", async () => {
    const fetched: string[] = [];
    const fetchFn = vi.fn(async (u: string) => {
      fetched.push(String(u));
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode("B").buffer };
    }) as never;
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), host: "docs.example.com", nginxDetected: false },
      {
        isPrivileged: () => false,
        plat: { os: "windows", arch: "amd64" },
        installer: { whichCaddy: () => null, exists: () => false, fetchFn, mkdirp: () => {}, writeFile: () => {}, chmod: () => {} },
      },
    );
    expect(out.kind).toBe("needs-privilege");
    if (out.kind === "needs-privilege") {
      expect(out.privilegedCommands.join("\n")).toMatch(/caddy-service\.exe" install/);
      expect(out.privilegedCommands.join("\n")).not.toContain("sudo");
    }
    expect(fetched.some((u) => u.includes("caddyserver.com/api/download?os=windows"))).toBe(true);
    expect(fetched.some((u) => u.includes("winsw/releases/download"))).toBe(true);
  });
```
> 참고: `runInstallSelfHosted`의 두 번째 인자 `deps`에 `plat?: Platform`과 `isPrivileged?: () => boolean` 주입점을 추가한다(아래 구현). 기존 unix 테스트의 `isRoot: () => false` 주입은 `isPrivileged: () => false`로 바꾼다(3곳: `reuse` 상수, non-root 테스트, root 테스트의 `isRoot: () => true`→`isPrivileged: () => true`).

`test/deprovision-selfhosted.test.ts`에 windows 케이스 추가:
```ts
  it("windows non-admin removal deletes user files and returns privileged commands", () => {
    const out = runDeprovisionSelfHosted({
      isPrivileged: () => false,
      plat: { os: "windows", arch: "amd64" },
    });
    expect(out.kind).toBe("needs-privilege");
    if (out.kind === "needs-privilege") {
      expect(out.privilegedCommands.join("\n")).toMatch(/caddy-service\.exe" uninstall/);
    }
  });
```
> 기존 두 테스트의 `isRoot:` 주입도 `isPrivileged:`로 개명. windows 케이스는 `beforeEach`가 만든 `stagedServicePath()`(기본 plat=현재 OS)와 별개로, plat=windows일 때 `stagedServicePath(windows)`(=serviceDir/caddy-service.xml)를 지운다 — 파일 존재 단언은 하지 않는다(경로가 OS마다 달라 rmSync는 force로 무해).

- [ ] **Step 2: 테스트 실패 확인**

Run: `npx vitest run test/setup-selfhosted.test.ts test/deprovision-selfhosted.test.ts`
Expected: FAIL — `plat`/`isPrivileged` 주입점 미존재, windows에서 WinSW 미다운로드.

- [ ] **Step 3: 구현 — setup-selfhosted.ts**

import 교체:
```ts
import { detectPlatform, type Platform } from "../lib/platform.js";
import {
  downloadCaddy,
  downloadWinsw,
  writeServiceFile,
  installService,
  privilegedInstallCommands,
  caddyfilePath,
  isPrivileged as realIsPrivileged,
  type Deps,
} from "../lib/installer.js";
```
`runInstallSelfHosted` 시그니처의 `deps` 타입 확장 + 본문 조정:
```ts
export async function runInstallSelfHosted(
  args: SelfHostedSetupArgs,
  deps: { installer?: Deps; isPrivileged?: () => boolean; plat?: Platform } = {},
): Promise<InstallOutcome> {
  const plat = deps.plat ?? detectPlatform(); // windows/darwin/linux (throws only on NAS)
  const privileged = deps.isPrivileged ?? (() => realIsPrivileged(plat, deps.installer));
```
(이후 `mkdirSync(serveRoot)`·config 저장·nginx 분기는 그대로.)
Caddyfile 기록 이후의 다운로드/서비스 파일 블록을 아래로 교체:
```ts
  const { path: caddyBin, reused } = await downloadCaddy(deps.installer, plat);
  if (plat.os === "windows") await downloadWinsw(deps.installer, plat);
  writeServiceFile(caddyBin, deps.installer, plat);

  if (!privileged()) {
    return {
      kind: "needs-privilege",
      cfg,
      caddyBin,
      reused,
      caddyfilePath: cfPath,
      privilegedCommands: privilegedInstallCommands(plat),
      warning: SECURITY_WARNING,
    };
  }

  installService(deps.installer, plat);
  return { kind: "installed", cfg, caddyBin, reused, caddyfilePath: cfPath, warning: SECURITY_WARNING };
}
```
(기존 `const plat = detectPlatform();`·`const isRoot = ...`·`if (!isRoot())` 라인은 위 교체로 제거됨. `realIsRoot` import 잔재 없도록 정리.)

- [ ] **Step 4: 구현 — deprovision-selfhosted.ts**

import 교체:
```ts
import { rmSync } from "node:fs";
import { detectPlatform, type Platform } from "../lib/platform.js";
import {
  removeService,
  privilegedRemoveCommands,
  caddyfilePath,
  stagedServicePath,
  isPrivileged as realIsPrivileged,
  type Deps,
} from "../lib/installer.js";
```
아웃컴·본문:
```ts
export function runDeprovisionSelfHosted(
  deps: { installer?: Deps; isPrivileged?: () => boolean; plat?: Platform } = {},
): SelfHostedDeprovisionOutcome {
  const plat = deps.plat ?? detectPlatform();
  const privileged = deps.isPrivileged ?? (() => realIsPrivileged(plat, deps.installer));
  rmSync(caddyfilePath(), { force: true });
  rmSync(stagedServicePath(plat), { force: true });
  if (!privileged()) {
    return { kind: "needs-privilege", privilegedCommands: privilegedRemoveCommands(plat) };
  }
  removeService(deps.installer, plat);
  return { kind: "removed" };
}
```

- [ ] **Step 5: 구현 — index.ts 플랫폼별 헤더**

setup `--install`의 `needs-privilege` 분기(약 105–107행) 교체:
```ts
        if (outcome.kind === "needs-privilege") {
          console.log(
            process.platform === "win32"
              ? "\nOpen an elevated (Administrator) PowerShell and run:\n"
              : "\nRun these as root to register the boot service:\n",
          );
          for (const cmd of outcome.privilegedCommands) console.log(`  ${cmd}`);
        } else {
          console.log("\nCaddy service installed and started (survives reboot).");
        }
```
deprovision의 `needs-privilege` 분기(약 211–213행) 교체:
```ts
        if (outcome.kind === "needs-privilege") {
          console.log(
            process.platform === "win32"
              ? "Open an elevated (Administrator) PowerShell and run:\n"
              : "Run these as root to remove the Caddy service:\n",
          );
          for (const cmd of outcome.privilegedCommands) console.log(`  ${cmd}`);
        } else {
```

- [ ] **Step 6: 전체 테스트 + 타입 + 빌드 확인**

Run: `npm test && npm run typecheck && npm run build`
Expected: PASS — 신규 windows 케이스 통과 + 기존 무회귀, 타입·빌드 클린.

- [ ] **Step 7: (수동 스모크) CLI 도움말이 깨지지 않는지 확인**

Run: `node dist/index.js setup --help`
Expected: `--install` 옵션이 보이고 에러 없이 종료(실제 설치는 Windows 관리자에서만; 여기선 배선 회귀만 확인).

- [ ] **Step 8: 커밋**

```bash
git add src/commands/setup-selfhosted.ts src/commands/deprovision-selfhosted.ts src/index.ts test/setup-selfhosted.test.ts test/deprovision-selfhosted.test.ts
git commit -m "feat: windows routing for setup --install / deprovision (Phase 3)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## 최종 검증 (플랜 완료 후)

- [ ] `npm test && npm run typecheck && npm run build` 전부 green (기존 286 + 신규 windows 케이스).
- [ ] 동결 4파일 무수정 확인: `git diff --name-only main..HEAD` 에 `aws.ts`/`cloudfront.ts`/`terraform.ts`/`snippet.ts` 없음.
- [ ] PR #42 본문 Phase 3 체크박스에서 "Windows 서비스 통합" 체크 + Phase 3 진행 코멘트 추가(NAS/DDNS는 미완 유지).

---

## Self-Review 결과 (작성자 체크)

**Spec 커버리지:**
- Windows 감지 + winswDownloadUrl → Task 1 ✅
- winswXml 생성기 → Task 2 ✅
- privilegedCommands 개명 → Task 3 ✅
- serviceDir/caddyBinDest(win)/winswBinDest/downloadWinsw/isPrivileged → Task 4 ✅
- writeServiceFile/installService/removeService/privileged*Commands windows 분기 → Task 5 ✅
- runInstallSelfHosted/runDeprovisionSelfHosted windows 라우팅 + index 헤더 → Task 6 ✅
- 테스트(무네트워크·무관리자·plat 주입) → 각 태스크 ✅
- 수용 기준(재부팅 생존/비관리자 명령 출력/nginx 폴백/deprovision 보존/`_meta`·index/무회귀) → Task 1–6 + 최종 검증 ✅

**Placeholder 스캔:** "구현 시 확정" 항목은 실행 가능한 검증 스텝(Step 1/Step 4의 gh·curl 명령)으로 구체화됨 — 미해결 placeholder 없음.

**타입 일관성:** `Platform.os` 유니온, `privilegedCommands`/`needs-privilege`, `downloadCaddy(d, plat)`·`downloadWinsw(d, plat)`·`isPrivileged(plat, d)`, `runInstallSelfHosted(args, { installer, isPrivileged, plat })` 시그니처가 태스크 간 일치 확인 ✅
