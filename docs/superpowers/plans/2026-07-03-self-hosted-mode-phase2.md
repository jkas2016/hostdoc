# self-hosted 모드 Phase 2 (자동 설치) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `hostdoc setup --serve-root <p> --install`이 Caddy를 확보(재사용/다운로드)하고 Caddyfile을 기록하고 OS 시스템 서비스(launchd/systemd)로 등록·구동해 재부팅 후에도 서빙이 유지되게 하며, `hostdoc deprovision`이 이를 되돌린다.

**Architecture:** 플랫폼 감지·서비스 파일 생성은 순수 함수(`platform.ts`/`service.ts`), 다운로드·파일 기록·서비스 제어는 주입 가능한 `run`/`fetch` 경계(`installer.ts`) 뒤로 격리 — `terraform.ts`가 `execFileSync`로 shell-out하는 것과 동형. Caddyfile은 Phase 1 `caddySnippet`을 **재사용**해 사용자 소유 경로(`~/.config/hostdoc/Caddyfile`)에 기록하고, 바이너리는 PATH 재사용 또는 `~/.local/bin/caddy`로 다운로드(둘 다 비특권). 시스템 서비스 파일 배치·활성화만 root가 필요하며, root이 아니면 **정확한 `sudo` 명령을 출력하고 중단**(hostdoc이 임의 sudo 실행 안 함).

**Tech Stack:** TypeScript(ESM, `.js` 확장자 import), Node 18+(global `fetch`), Commander, Vitest.

## Global Constraints

- ESM: `.ts` 소스의 상대 import는 `.js` 확장자 필수 (`./lib/installer.js`).
- 빌드는 `tsc`(emit), 타입체크는 `tsgo`(`npm run typecheck`). 둘 다 통과해야 함.
- 테스트는 `vitest run`. **AWS 크레덴셜·Terraform·실네트워크·root 없이** 통과해야 함(CI 불변).
- 기존 `s3-website`·`cloudfront`·Phase 1 self-hosted 동작·테스트 무회귀가 전제. `src/lib/aws.ts`·`src/lib/cloudfront.ts`·`src/lib/terraform.ts`·`src/lib/snippet.ts`는 수정하지 않는다.
- Caddy 자동설치는 **Caddy 전용**. nginx는 스니펫 수동 유지(Phase 1).
- 시스템 서비스 파일·바이너리·Caddyfile 경로는 절대경로로 서비스에 전달 — 특권 단계에서 config/HOME에 의존하지 않는다.
- `--install`은 **가산적** — 플래그 없으면 Phase 1 스니펫 경로(`runSetupSelfHosted`) 그대로.
- 커밋 메시지 말미: `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.

## File Structure

- Create `src/lib/platform.ts` — 순수: 플랫폼/아키텍처 감지 → Caddy 다운로드 URL. win32 → Phase 3 에러.
- Modify `src/lib/which.ts` — `whichPath(bin)` 추가(절대경로 반환; 서비스 ExecStart용). 기존 `onPath` 유지.
- Create `src/lib/service.ts` — 순수: `launchdPlist`/`systemdUnit` 파일 내용 생성기 + 라벨/유닛 상수.
- Create `src/lib/installer.ts` — I/O 경계: 경로 헬퍼 + `downloadCaddy`/`installService`/`removeService` + `sudoInstallCommands`/`sudoRemoveCommands` + `isRoot`.
- Modify `src/commands/setup-selfhosted.ts` — `runInstallSelfHosted`(Caddy 확보 → Caddyfile·서비스 파일 기록 → root면 설치, 아니면 sudo 명령). nginx면 스니펫 폴백.
- Create `src/commands/deprovision-selfhosted.ts` — self-hosted teardown(사용자 파일 제거 + root면 removeService, 아니면 sudo 명령).
- Modify `src/index.ts` — `setup --install` 배선, `deprovision` 모드 라우팅.
- Tests: `test/platform.test.ts`, `test/which.test.ts`, `test/service.test.ts`, `test/installer.test.ts`, `test/setup-selfhosted.test.ts`(확장), `test/deprovision-selfhosted.test.ts`.

---

### Task 1: platform.ts — 플랫폼 감지 + Caddy 다운로드 URL

**Files:**
- Create: `src/lib/platform.ts`
- Test: `test/platform.test.ts`

**Interfaces:**
- Produces:
  - `interface Platform { os: "darwin" | "linux"; arch: "amd64" | "arm64" }`
  - `function detectPlatform(nodePlatform?: string, nodeArch?: string): Platform` — 기본값 `process.platform`/`process.arch`. 미지원 → throw.
  - `function caddyDownloadUrl(plat: Platform): string`

- [ ] **Step 1: Write the failing test**

Create `test/platform.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { detectPlatform, caddyDownloadUrl } from "../src/lib/platform.js";

describe("detectPlatform", () => {
  it("maps darwin + arm64", () => {
    expect(detectPlatform("darwin", "arm64")).toEqual({ os: "darwin", arch: "arm64" });
  });
  it("maps linux + x64 to amd64", () => {
    expect(detectPlatform("linux", "x64")).toEqual({ os: "linux", arch: "amd64" });
  });
  it("throws a Phase 3 error for win32", () => {
    expect(() => detectPlatform("win32", "x64")).toThrow(/Phase 3|not supported/i);
  });
  it("throws for an unsupported arch", () => {
    expect(() => detectPlatform("linux", "ia32")).toThrow(/arch/i);
  });
});

describe("caddyDownloadUrl", () => {
  it("builds the official download URL from os + arch", () => {
    expect(caddyDownloadUrl({ os: "linux", arch: "amd64" })).toBe(
      "https://caddyserver.com/api/download?os=linux&arch=amd64",
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/platform.test.ts`
Expected: FAIL — `Cannot find module '../src/lib/platform.js'`.

- [ ] **Step 3: Write minimal implementation**

Create `src/lib/platform.ts`:

```ts
export interface Platform {
  os: "darwin" | "linux";
  arch: "amd64" | "arm64";
}

/**
 * Map Node's process.platform/arch to Caddy's download naming. Only the
 * platforms Phase 2 supports (macOS, Linux) are accepted; everything else
 * (Windows, NAS packaging) is deferred to Phase 3 with a clear error rather
 * than silently picking the wrong binary.
 */
export function detectPlatform(
  nodePlatform: string = process.platform,
  nodeArch: string = process.arch,
): Platform {
  let os: Platform["os"];
  if (nodePlatform === "darwin") os = "darwin";
  else if (nodePlatform === "linux") os = "linux";
  else
    throw new Error(
      `Automatic install is not supported on "${nodePlatform}" yet (Windows/NAS is Phase 3). ` +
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/platform.test.ts` → Expected: PASS (5 tests).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/platform.ts test/platform.test.ts
git commit -m "feat: platform detection + Caddy download URL (Phase 2)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: which.ts — `whichPath` (절대경로 해석)

**Files:**
- Modify: `src/lib/which.ts`
- Test: `test/which.test.ts`

**Interfaces:**
- Consumes: 기존 `onPath`(무변경).
- Produces: `function whichPath(bin: string): string | null` — PATH의 첫 디렉토리에서 `bin`(또는 `bin.exe`)의 절대경로를 반환, 없으면 `null`. 서비스 ExecStart는 절대경로가 필요하므로 boolean이 아닌 경로가 필요.

- [ ] **Step 1: Write the failing test**

Create `test/which.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { whichPath } from "../src/lib/which.js";

let dir: string;
const savedPath = process.env.PATH;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "which-"));
});
afterEach(() => {
  process.env.PATH = savedPath;
});

describe("whichPath", () => {
  it("returns the absolute path of a binary on PATH", () => {
    const bin = join(dir, "mybin");
    writeFileSync(bin, "#!/bin/sh\n");
    chmodSync(bin, 0o755);
    process.env.PATH = `${dir}${delimiter}/nonexistent`;
    expect(whichPath("mybin")).toBe(bin);
  });
  it("returns null when the binary is not on PATH", () => {
    process.env.PATH = dir;
    expect(whichPath("definitely-not-here")).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/which.test.ts`
Expected: FAIL — `whichPath` is not exported.

- [ ] **Step 3: Write minimal implementation (append to `src/lib/which.ts`)**

Append after the existing `onPath`:

```ts
/** Absolute path of `bin` (or `bin.exe`) if found on PATH, else null. */
export function whichPath(bin: string): string | null {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = join(d, bin);
    if (existsSync(p)) return p;
    const pExe = join(d, `${bin}.exe`);
    if (existsSync(pExe)) return pExe;
  }
  return null;
}
```

(`existsSync`, `delimiter`, `join`는 이미 파일 상단에서 import됨.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/which.test.ts` → Expected: PASS (2 tests).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/which.ts test/which.test.ts
git commit -m "feat: add whichPath (absolute-path resolver for service ExecStart)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: service.ts — launchd plist + systemd unit 생성기

**Files:**
- Create: `src/lib/service.ts`
- Test: `test/service.test.ts`

**Interfaces:**
- Produces:
  - `const LAUNCHD_LABEL = "com.hostdoc.caddy"`
  - `const SYSTEMD_UNIT = "hostdoc-caddy"`
  - `interface ServiceOpts { caddyBin: string; caddyfilePath: string }`
  - `function launchdPlist(opts: ServiceOpts): string`
  - `function systemdUnit(opts: ServiceOpts): string`
- 참조: systemd 지시자는 공식 `caddyserver/dist/init/caddy.service`(Type/ExecStart/ExecReload/AmbientCapabilities/WantedBy)에서 검증. 우리는 다운로드 바이너리 + hostdoc Caddyfile 경로로 파라미터화하고, 전용 `caddy` 유저 생성 복잡도를 피하려 `User/Group`을 생략(서비스는 root로 구동; `CAP_NET_BIND_SERVICE` 유지).

- [ ] **Step 1: Write the failing test**

Create `test/service.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { launchdPlist, systemdUnit, LAUNCHD_LABEL } from "../src/lib/service.js";

const opts = { caddyBin: "/usr/local/bin/caddy", caddyfilePath: "/home/u/.config/hostdoc/Caddyfile" };

describe("systemdUnit", () => {
  const u = systemdUnit(opts);
  it("runs caddy with the config", () =>
    expect(u).toContain("ExecStart=/usr/local/bin/caddy run --config /home/u/.config/hostdoc/Caddyfile"));
  it("reloads on config change", () =>
    expect(u).toContain("ExecReload=/usr/local/bin/caddy reload --config /home/u/.config/hostdoc/Caddyfile --force"));
  it("binds privileged ports without full root", () =>
    expect(u).toContain("AmbientCapabilities=CAP_NET_BIND_SERVICE"));
  it("restarts on failure", () => expect(u).toContain("Restart=on-failure"));
  it("starts at boot", () => expect(u).toContain("WantedBy=multi-user.target"));
});

describe("launchdPlist", () => {
  const p = launchdPlist(opts);
  it("uses the hostdoc label", () =>
    expect(p).toContain(`<string>${LAUNCHD_LABEL}</string>`));
  it("passes caddy run --config as program arguments", () => {
    expect(p).toContain("<string>/usr/local/bin/caddy</string>");
    expect(p).toContain("<string>run</string>");
    expect(p).toContain("<string>--config</string>");
    expect(p).toContain("<string>/home/u/.config/hostdoc/Caddyfile</string>");
  });
  it("runs at load and stays alive (reboot/crash survival)", () => {
    expect(p).toContain("<key>RunAtLoad</key>");
    expect(p).toContain("<key>KeepAlive</key>");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/service.test.ts`
Expected: FAIL — `Cannot find module '../src/lib/service.js'`.

- [ ] **Step 3: Write minimal implementation**

Create `src/lib/service.ts`:

```ts
export const LAUNCHD_LABEL = "com.hostdoc.caddy";
export const SYSTEMD_UNIT = "hostdoc-caddy";

export interface ServiceOpts {
  caddyBin: string;
  caddyfilePath: string;
}

/**
 * systemd unit. Directives verified against Caddy's official
 * caddyserver/dist/init/caddy.service; parameterized to our downloaded binary
 * and hostdoc Caddyfile. User/Group are omitted (runs as root) to avoid
 * cross-distro `useradd`; CAP_NET_BIND_SERVICE is kept for defense.
 */
export function systemdUnit(opts: ServiceOpts): string {
  return (
    [
      "[Unit]",
      "Description=hostdoc Caddy web server",
      "Documentation=https://caddyserver.com/docs/",
      "After=network.target network-online.target",
      "Requires=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `ExecStart=${opts.caddyBin} run --config ${opts.caddyfilePath}`,
      `ExecReload=${opts.caddyBin} reload --config ${opts.caddyfilePath} --force`,
      "Restart=on-failure",
      "TimeoutStopSec=5s",
      "AmbientCapabilities=CAP_NET_BIND_SERVICE",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
    ].join("\n") + "\n"
  );
}

/** macOS LaunchDaemon plist: run caddy at load, keep alive across crash/reboot. */
export function launchdPlist(opts: ServiceOpts): string {
  return (
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      `  <string>${LAUNCHD_LABEL}</string>`,
      "  <key>ProgramArguments</key>",
      "  <array>",
      `    <string>${opts.caddyBin}</string>`,
      "    <string>run</string>",
      "    <string>--config</string>",
      `    <string>${opts.caddyfilePath}</string>`,
      "  </array>",
      "  <key>RunAtLoad</key>",
      "  <true/>",
      "  <key>KeepAlive</key>",
      "  <true/>",
      "  <key>StandardOutPath</key>",
      "  <string>/var/log/hostdoc-caddy.log</string>",
      "  <key>StandardErrorPath</key>",
      "  <string>/var/log/hostdoc-caddy.log</string>",
      "</dict>",
      "</plist>",
    ].join("\n") + "\n"
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/service.test.ts` → Expected: PASS (9 tests).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/service.ts test/service.test.ts
git commit -m "feat: launchd plist + systemd unit generators (Phase 2)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 4: installer.ts — 경로 헬퍼 + 다운로드/설치/제거 I/O 경계

**Files:**
- Create: `src/lib/installer.ts`
- Test: `test/installer.test.ts`

**Interfaces:**
- Consumes: `detectPlatform`/`caddyDownloadUrl`(Task 1), `whichPath`(Task 2), `launchdPlist`/`systemdUnit`/`LAUNCHD_LABEL`/`SYSTEMD_UNIT`(Task 3), `configPath`(`src/lib/config.ts`).
- Produces:
  - `interface Deps { run?; fetchFn?; writeFile?; copy?; chmod?; mkdirp?; exists?; remove?; whichCaddy? }` (모두 optional; 미주입 시 실제 Node 구현).
  - `function isRoot(): boolean`
  - `function caddyfilePath(): string` · `function caddyBinDest(): string` · `function stagedServicePath(plat?): string` · `function systemServicePath(plat?): string`
  - `function downloadCaddy(deps?: Deps): Promise<{ path: string; reused: boolean }>`
  - `function writeServiceFile(caddyBin: string, deps?: Deps, plat?: Platform): void` — staged 경로에 서비스 파일 기록(비특권).
  - `function installService(deps?: Deps, plat?: Platform): void` — staged→system 복사 + enable/start (root).
  - `function removeService(deps?: Deps, plat?: Platform): void` — disable/stop + system 파일 제거 (root).
  - `function sudoInstallCommands(plat?: Platform): string[]` · `function sudoRemoveCommands(plat?: Platform): string[]`

- [ ] **Step 1: Write the failing test**

Create `test/installer.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Deps } from "../src/lib/installer.js";
import {
  downloadCaddy,
  writeServiceFile,
  installService,
  removeService,
  sudoInstallCommands,
  sudoRemoveCommands,
  systemServicePath,
} from "../src/lib/installer.js";

const linux = { os: "linux", arch: "amd64" } as const;
const darwin = { os: "darwin", arch: "arm64" } as const;

function spyDeps(over: Partial<Deps> = {}): Required<Deps> & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    run: (cmd, args) => calls.push([cmd, ...args]),
    fetchFn: vi.fn(),
    writeFile: () => {},
    copy: (s, d) => calls.push(["copy", s, d]),
    chmod: () => {},
    mkdirp: () => {},
    exists: () => true,
    remove: (p) => calls.push(["remove", p]),
    whichCaddy: () => null,
    ...over,
    calls,
  } as Required<Deps> & { calls: string[][] };
}

describe("downloadCaddy", () => {
  it("reuses caddy already on PATH (no fetch, no write)", async () => {
    const fetchFn = vi.fn();
    const out = await downloadCaddy({ whichCaddy: () => "/usr/bin/caddy", fetchFn });
    expect(out).toEqual({ path: "/usr/bin/caddy", reused: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("downloads, writes, and chmods when caddy is absent", async () => {
    const written: string[] = [];
    const chmodded: Array<[string, number]> = [];
    const fetchFn = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new TextEncoder().encode("BINARY").buffer,
    })) as never;
    const out = await downloadCaddy({
      whichCaddy: () => null,
      exists: () => false,
      fetchFn,
      mkdirp: () => {},
      writeFile: (p) => written.push(p),
      chmod: (p, m) => chmodded.push([p, m]),
    });
    expect(out.reused).toBe(false);
    expect(out.path).toMatch(/caddy$/);
    expect(written).toContain(out.path);
    expect(chmodded[0][1]).toBe(0o755);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("throws on a non-ok download response", async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 502 })) as never;
    await expect(
      downloadCaddy({ whichCaddy: () => null, exists: () => false, fetchFn }),
    ).rejects.toThrow(/502/);
  });
});

describe("installService (linux)", () => {
  it("copies the staged unit to the system path and enables it", () => {
    const d = spyDeps();
    installService(d, linux);
    const flat = d.calls.map((c) => c.join(" "));
    expect(flat.some((c) => c.startsWith("copy "))).toBe(true);
    expect(flat).toContain("systemctl daemon-reload");
    expect(flat).toContain("systemctl enable --now hostdoc-caddy");
  });
});

describe("installService (darwin)", () => {
  it("copies the staged plist and bootstraps it", () => {
    const d = spyDeps();
    installService(d, darwin);
    const flat = d.calls.map((c) => c.join(" "));
    expect(flat.some((c) => c.startsWith("copy "))).toBe(true);
    expect(flat).toContain(`launchctl bootstrap system ${systemServicePath(darwin)}`);
  });
});

describe("removeService (linux)", () => {
  it("disables the service and removes the system unit", () => {
    const d = spyDeps({ exists: () => true });
    removeService(d, linux);
    const flat = d.calls.map((c) => c.join(" "));
    expect(flat).toContain("systemctl disable --now hostdoc-caddy");
    expect(flat).toContain(`remove ${systemServicePath(linux)}`);
  });
});

describe("sudo command builders", () => {
  it("install commands reference cp + enable (linux)", () => {
    const cmds = sudoInstallCommands(linux);
    expect(cmds.some((c) => c.includes("cp "))).toBe(true);
    expect(cmds.some((c) => c.includes("systemctl enable --now hostdoc-caddy"))).toBe(true);
  });
  it("remove commands reference disable + rm (linux)", () => {
    const cmds = sudoRemoveCommands(linux);
    expect(cmds.some((c) => c.includes("systemctl disable --now hostdoc-caddy"))).toBe(true);
    expect(cmds.some((c) => c.includes("rm "))).toBe(true);
  });
});

describe("writeServiceFile", () => {
  it("writes the staged unit content (linux)", () => {
    const written: Array<[string, string]> = [];
    writeServiceFile("/usr/local/bin/caddy", {
      mkdirp: () => {},
      writeFile: (p, data) => written.push([p, String(data)]),
    }, linux);
    expect(written[0][1]).toContain("ExecStart=/usr/local/bin/caddy run --config");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/installer.test.ts`
Expected: FAIL — `Cannot find module '../src/lib/installer.js'`.

- [ ] **Step 3: Write minimal implementation**

Create `src/lib/installer.ts`:

```ts
import { execFileSync } from "node:child_process";
import {
  writeFileSync,
  copyFileSync,
  chmodSync,
  mkdirSync,
  existsSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { configPath } from "./config.js";
import { whichPath } from "./which.js";
import { detectPlatform, caddyDownloadUrl, type Platform } from "./platform.js";
import { launchdPlist, systemdUnit, LAUNCHD_LABEL, SYSTEMD_UNIT } from "./service.js";

/** Injection seam so tests never execute commands, fetch, or touch system paths. */
export interface Deps {
  run?: (cmd: string, args: string[]) => void;
  fetchFn?: typeof fetch;
  writeFile?: (p: string, data: Buffer | string) => void;
  copy?: (src: string, dst: string) => void;
  chmod?: (p: string, mode: number) => void;
  mkdirp?: (p: string) => void;
  exists?: (p: string) => boolean;
  remove?: (p: string) => void;
  whichCaddy?: () => string | null;
}

function withDefaults(d: Deps): Required<Deps> {
  return {
    run: (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" }),
    fetchFn: (...a) => fetch(...a),
    writeFile: (p, data) => writeFileSync(p, data),
    copy: (src, dst) => copyFileSync(src, dst),
    chmod: (p, mode) => chmodSync(p, mode),
    mkdirp: (p) => mkdirSync(p, { recursive: true }),
    exists: (p) => existsSync(p),
    remove: (p) => rmSync(p, { force: true }),
    whichCaddy: () => whichPath("caddy"),
    ...d,
  };
}

export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** User-writable Caddyfile path (served config; read by the root service). */
export function caddyfilePath(): string {
  return join(dirname(configPath()), "Caddyfile");
}

/** User-writable binary destination when Caddy is not already on PATH. */
export function caddyBinDest(): string {
  return join(homedir(), ".local", "bin", "caddy");
}

/** User-writable staging path for the service file (copied to the system path). */
export function stagedServicePath(plat: Platform = detectPlatform()): string {
  const base = dirname(configPath());
  return plat.os === "darwin"
    ? join(base, `${LAUNCHD_LABEL}.plist`)
    : join(base, `${SYSTEMD_UNIT}.service`);
}

/** Privileged system location the service file must live in to survive reboot. */
export function systemServicePath(plat: Platform = detectPlatform()): string {
  return plat.os === "darwin"
    ? `/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`
    : `/etc/systemd/system/${SYSTEMD_UNIT}.service`;
}

/** Reuse caddy on PATH; else download the static binary to a user path. */
export async function downloadCaddy(
  d: Deps = {},
): Promise<{ path: string; reused: boolean }> {
  const deps = withDefaults(d);
  const existing = deps.whichCaddy();
  if (existing) return { path: existing, reused: true };
  const dest = caddyBinDest();
  if (deps.exists(dest)) return { path: dest, reused: true };

  const url = caddyDownloadUrl(detectPlatform());
  const res = await deps.fetchFn(url);
  if (!res.ok) throw new Error(`Caddy download failed: HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  deps.mkdirp(dirname(dest));
  deps.writeFile(dest, buf);
  deps.chmod(dest, 0o755);
  return { path: dest, reused: false };
}

/** Write the service file to the user-writable staging path (no privilege). */
export function writeServiceFile(
  caddyBin: string,
  d: Deps = {},
  plat: Platform = detectPlatform(),
): void {
  const deps = withDefaults(d);
  const content =
    plat.os === "darwin"
      ? launchdPlist({ caddyBin, caddyfilePath: caddyfilePath() })
      : systemdUnit({ caddyBin, caddyfilePath: caddyfilePath() });
  const staged = stagedServicePath(plat);
  deps.mkdirp(dirname(staged));
  deps.writeFile(staged, content);
}

/** Copy the staged service file into place and enable it (requires root). */
export function installService(d: Deps = {}, plat: Platform = detectPlatform()): void {
  const deps = withDefaults(d);
  deps.copy(stagedServicePath(plat), systemServicePath(plat));
  if (plat.os === "darwin") {
    deps.run("launchctl", ["bootstrap", "system", systemServicePath(plat)]);
  } else {
    deps.run("systemctl", ["daemon-reload"]);
    deps.run("systemctl", ["enable", "--now", SYSTEMD_UNIT]);
  }
}

/** Disable/stop the service and remove the system service file (requires root). */
export function removeService(d: Deps = {}, plat: Platform = detectPlatform()): void {
  const deps = withDefaults(d);
  const sys = systemServicePath(plat);
  if (plat.os === "darwin") {
    if (deps.exists(sys)) deps.run("launchctl", ["bootout", `system/${LAUNCHD_LABEL}`]);
    deps.remove(sys);
  } else {
    if (deps.exists(sys)) {
      deps.run("systemctl", ["disable", "--now", SYSTEMD_UNIT]);
      deps.remove(sys);
      deps.run("systemctl", ["daemon-reload"]);
    }
  }
}

/** Exact sudo commands to finish install when hostdoc is not run as root. */
export function sudoInstallCommands(plat: Platform = detectPlatform()): string[] {
  const staged = stagedServicePath(plat);
  const sys = systemServicePath(plat);
  if (plat.os === "darwin") {
    return [`sudo cp ${staged} ${sys}`, `sudo launchctl bootstrap system ${sys}`];
  }
  return [
    `sudo cp ${staged} ${sys}`,
    "sudo systemctl daemon-reload",
    `sudo systemctl enable --now ${SYSTEMD_UNIT}`,
  ];
}

/** Exact sudo commands to remove the system service when not run as root. */
export function sudoRemoveCommands(plat: Platform = detectPlatform()): string[] {
  const sys = systemServicePath(plat);
  if (plat.os === "darwin") {
    return [`sudo launchctl bootout system/${LAUNCHD_LABEL}`, `sudo rm -f ${sys}`];
  }
  return [
    `sudo systemctl disable --now ${SYSTEMD_UNIT}`,
    `sudo rm -f ${sys}`,
    "sudo systemctl daemon-reload",
  ];
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/installer.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/installer.ts test/installer.test.ts
git commit -m "feat: installer I/O boundary (download/install/remove Caddy service)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 5: setup `--install` — Caddy 자동 설치 흐름 + CLI 배선

**Files:**
- Modify: `src/commands/setup-selfhosted.ts`
- Modify: `src/index.ts`
- Test: `test/setup-selfhosted.test.ts` (확장)

**Interfaces:**
- Consumes: `chooseServer`(기존), `caddySnippet`/`nginxSnippet`(`snippet.ts`), `saveConfig`/`Config`(`config.ts`), `downloadCaddy`/`writeServiceFile`/`installService`/`sudoInstallCommands`/`caddyfilePath`/`isRoot`/`Deps`(Task 4), `detectPlatform`(Task 1).
- Produces:
  - `type InstallOutcome` (discriminated union: `snippet` | `installed` | `needs-root`).
  - `function runInstallSelfHosted(args: SelfHostedSetupArgs, deps?: { installer?: Deps; isRoot?: () => boolean }): Promise<InstallOutcome>`.

- [ ] **Step 1: Write the failing test (append to `test/setup-selfhosted.test.ts`)**

먼저 파일 상단 import에 추가:

```ts
import { runInstallSelfHosted } from "../src/commands/setup-selfhosted.js";
import { readFileSync, existsSync } from "node:fs";
import { caddyfilePath, stagedServicePath } from "../src/lib/installer.js";
```

그리고 새 describe 추가 (기존 `beforeEach`/`afterEach`가 `XDG_CONFIG_HOME`를 temp로 지정한다고 가정 — 없으면 이 describe 안에서 지정):

```ts
describe("runInstallSelfHosted", () => {
  const reuse = { installer: { whichCaddy: () => "/usr/bin/caddy" }, isRoot: () => false };

  it("nginx choice falls back to a manual snippet (no install)", async () => {
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), nginx: true, nginxDetected: false },
      reuse,
    );
    expect(out.kind).toBe("snippet");
    if (out.kind === "snippet") expect(out.snippet).toContain("server {");
  });

  it("non-root Caddy install stages files and returns sudo commands", async () => {
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), host: "docs.example.com", nginxDetected: false },
      reuse,
    );
    expect(out.kind).toBe("needs-root");
    if (out.kind === "needs-root") {
      expect(out.caddyBin).toBe("/usr/bin/caddy");
      expect(out.sudoCommands.join("\n")).toMatch(/cp .*(hostdoc-caddy\.service|com\.hostdoc\.caddy\.plist)/);
    }
    // Caddyfile + staged service file were written (user-writable), config saved.
    expect(existsSync(caddyfilePath())).toBe(true);
    expect(readFileSync(caddyfilePath(), "utf8")).toContain("docs.example.com");
    expect(existsSync(stagedServicePath())).toBe(true);
  });

  it("root Caddy install runs installService", async () => {
    const calls: string[][] = [];
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), nginxDetected: false },
      {
        isRoot: () => true,
        installer: {
          whichCaddy: () => "/usr/bin/caddy",
          copy: () => {},
          run: (cmd, args) => calls.push([cmd, ...args]),
        },
      },
    );
    expect(out.kind).toBe("installed");
    expect(calls.length).toBeGreaterThan(0);
  });
});
```

> `serveRoot()` 헬퍼: 각 테스트에서 `mkdtempSync(join(tmpdir(), "sf-serve-"))`를 반환하도록 파일 상단에 정의하거나 기존 헬퍼를 재사용. `XDG_CONFIG_HOME`는 `test/setup-env.ts`가 temp로 지정하므로 `caddyfilePath()`/config가 temp에 기록됨.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/setup-selfhosted.test.ts`
Expected: FAIL — `runInstallSelfHosted` is not exported.

- [ ] **Step 3: Implement `runInstallSelfHosted` (append to `src/commands/setup-selfhosted.ts`)**

파일 상단 import에 추가:

```ts
import { detectPlatform } from "../lib/platform.js";
import {
  downloadCaddy,
  writeServiceFile,
  installService,
  sudoInstallCommands,
  caddyfilePath,
  isRoot as realIsRoot,
  type Deps,
} from "../lib/installer.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
```

그리고 아래를 append:

```ts
const INSTALL_WARNING = [
  "Security: hostdoc only serves the serve directory; listing is off and /_* is blocked.",
  "Network exposure (port-forwarding, firewall, router) is your responsibility — expose only what you intend.",
].join("\n");

export type InstallOutcome =
  | { kind: "snippet"; cfg: Config; server: Server; snippet: string; warning: string }
  | {
      kind: "installed";
      cfg: Config;
      caddyBin: string;
      reused: boolean;
      caddyfilePath: string;
      warning: string;
    }
  | {
      kind: "needs-root";
      cfg: Config;
      caddyBin: string;
      reused: boolean;
      caddyfilePath: string;
      sudoCommands: string[];
      warning: string;
    };

/**
 * Auto-install path for `hostdoc setup --install`. Caddy only — an nginx choice
 * falls back to the manual snippet (nginx is not a single static binary).
 * Non-privileged prep (config, Caddyfile, binary, staged service file) runs as
 * the user; the privileged service step runs only when root, otherwise the
 * exact sudo commands are returned for the user to run.
 */
export async function runInstallSelfHosted(
  args: SelfHostedSetupArgs,
  deps: { installer?: Deps; isRoot?: () => boolean } = {},
): Promise<InstallOutcome> {
  const plat = detectPlatform(); // throws on win32 before any side effect
  const isRoot = deps.isRoot ?? realIsRoot;

  mkdirSync(args.serveRoot, { recursive: true });
  const cfg: Config = {
    mode: "self-hosted",
    serveRoot: args.serveRoot,
    host: args.host,
    port: args.port,
    scheme: args.scheme,
  };
  saveConfig(cfg);

  const server = chooseServer(args);
  if (server === "nginx") {
    const snippet = nginxSnippet({
      serveRoot: args.serveRoot,
      host: args.host,
      port: args.port,
    });
    return { kind: "snippet", cfg, server, snippet, warning: INSTALL_WARNING };
  }

  // Write the Caddyfile (reuse the Phase 1 generator) to a user-writable path.
  const cfPath = caddyfilePath();
  mkdirSync(dirname(cfPath), { recursive: true });
  writeFileSync(
    cfPath,
    caddySnippet({ serveRoot: args.serveRoot, host: args.host, port: args.port }) + "\n",
  );

  const { path: caddyBin, reused } = await downloadCaddy(deps.installer);
  writeServiceFile(caddyBin, deps.installer, plat);

  if (!isRoot()) {
    return {
      kind: "needs-root",
      cfg,
      caddyBin,
      reused,
      caddyfilePath: cfPath,
      sudoCommands: sudoInstallCommands(plat),
      warning: INSTALL_WARNING,
    };
  }

  installService(deps.installer, plat);
  return { kind: "installed", cfg, caddyBin, reused, caddyfilePath: cfPath, warning: INSTALL_WARNING };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/setup-selfhosted.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Wire `--install` into `src/index.ts`**

`setup` 커맨드에 옵션 추가 (`--caddy` 옵션 라인 다음):

```ts
  .option("--install", "download + install Caddy and register a boot service (self-hosted)")
```

`setup` action의 `if (opts.serveRoot) {` 블록 최상단(현행 78행 `const { cfg, server, snippet, warning } = runSetupSelfHosted({` 앞)에 install 분기를 삽입:

```ts
      if (opts.serveRoot && opts.install) {
        const outcome = await runInstallSelfHosted({
          serveRoot: opts.serveRoot,
          host: opts.host,
          port: opts.port ? Number(opts.port) : undefined,
          scheme: opts.scheme,
          nginx: opts.nginx,
          caddy: opts.caddy,
          nginxDetected: onPath("nginx"),
        });
        if (outcome.kind === "snippet") {
          console.log(`Configured self-hosted mode; serve root: ${outcome.cfg.serveRoot}`);
          console.log(
            "\nnginx is not auto-installed (not a single static binary). Add this nginx config, then reload nginx:\n",
          );
          console.log(outcome.snippet);
          console.log(`\n${outcome.warning}`);
          return;
        }
        console.log(
          `Configured self-hosted mode; serve root: ${outcome.cfg.serveRoot}`,
        );
        console.log(
          `Caddy: ${outcome.caddyBin}${outcome.reused ? " (reused)" : " (downloaded)"}`,
        );
        console.log(`Caddyfile: ${outcome.caddyfilePath}`);
        if (outcome.kind === "needs-root") {
          console.log("\nRun these as root to register the boot service:\n");
          for (const cmd of outcome.sudoCommands) console.log(`  ${cmd}`);
        } else {
          console.log("\nCaddy service installed and started (survives reboot).");
        }
        console.log(`\n${outcome.warning}`);
        return;
      }
```

(`setup` action은 이미 `async`이므로 `await` 사용 가능 — 현행 75행 `.action(async (opts) => {`.)

- [ ] **Step 6: Run the full suite + typecheck**

Run: `npx vitest run` → Expected: 전체 스위트 PASS (기존 setup 스니펫 경로 무회귀).
Run: `npm run typecheck` → Expected: no errors.
Run: `npm run build` → Expected: `tsc` emits `dist/` without errors.

- [ ] **Step 7: Commit**

```bash
git add src/commands/setup-selfhosted.ts src/index.ts test/setup-selfhosted.test.ts
git commit -m "feat: hostdoc setup --install (auto-install Caddy + boot service)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 6: `deprovision` self-hosted 라우팅 (서비스만 중지·해제)

**Files:**
- Create: `src/commands/deprovision-selfhosted.ts`
- Modify: `src/index.ts`
- Test: `test/deprovision-selfhosted.test.ts`

**Interfaces:**
- Consumes: `removeService`/`sudoRemoveCommands`/`caddyfilePath`/`stagedServicePath`/`isRoot`/`Deps`(Task 4), `loadConfig`(`config.ts`).
- Produces:
  - `type SelfHostedDeprovisionOutcome = { kind: "removed" } | { kind: "needs-root"; sudoCommands: string[] }`
  - `function runDeprovisionSelfHosted(deps?: { installer?: Deps; isRoot?: () => boolean }): SelfHostedDeprovisionOutcome`
- 라우팅: `deprovision` action이 `loadConfig()?.serveRoot`로 self-hosted를 판별(모드 파생 원칙과 동일한 판별자) — 있으면 self-hosted teardown, 없으면 기존 terraform destroy.

- [ ] **Step 1: Write the failing test**

Create `test/deprovision-selfhosted.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { runDeprovisionSelfHosted } from "../src/commands/deprovision-selfhosted.js";
import { caddyfilePath, stagedServicePath, systemServicePath } from "../src/lib/installer.js";

// XDG_CONFIG_HOME is repointed to a temp dir by test/setup-env.ts.
beforeEach(() => {
  const cfDir = dirname(caddyfilePath());
  mkdirSync(cfDir, { recursive: true });
  writeFileSync(caddyfilePath(), "example.com {\n}\n");
  writeFileSync(stagedServicePath(), "unit\n");
});

describe("runDeprovisionSelfHosted", () => {
  it("removes user-owned files and returns sudo commands when not root", () => {
    const out = runDeprovisionSelfHosted({ isRoot: () => false });
    expect(existsSync(caddyfilePath())).toBe(false); // user file removed
    expect(existsSync(stagedServicePath())).toBe(false);
    expect(out.kind).toBe("needs-root");
    if (out.kind === "needs-root") {
      expect(out.sudoCommands.some((c) => c.includes("rm "))).toBe(true);
      expect(out.sudoCommands.some((c) => c.includes(systemServicePath()))).toBe(true);
    }
  });

  it("removes the system service directly when root", () => {
    const calls: string[][] = [];
    const out = runDeprovisionSelfHosted({
      isRoot: () => true,
      installer: {
        exists: () => true,
        run: (cmd, args) => calls.push([cmd, ...args]),
        remove: () => {},
      },
    });
    expect(out.kind).toBe("removed");
    expect(calls.length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/deprovision-selfhosted.test.ts`
Expected: FAIL — `Cannot find module '../src/commands/deprovision-selfhosted.js'`.

- [ ] **Step 3: Implement `src/commands/deprovision-selfhosted.ts`**

```ts
import { rmSync } from "node:fs";
import {
  removeService,
  sudoRemoveCommands,
  caddyfilePath,
  stagedServicePath,
  isRoot as realIsRoot,
  type Deps,
} from "../lib/installer.js";

export type SelfHostedDeprovisionOutcome =
  | { kind: "removed" }
  | { kind: "needs-root"; sudoCommands: string[] };

/**
 * Tear down a self-hosted install: stop + unregister the service and remove its
 * files. Published files (serveRoot) and the Caddy binary are intentionally
 * kept. User-owned files (Caddyfile + staged unit) are removed here; the
 * privileged system-service removal runs only when root, otherwise the exact
 * sudo commands are returned.
 */
export function runDeprovisionSelfHosted(
  deps: { installer?: Deps; isRoot?: () => boolean } = {},
): SelfHostedDeprovisionOutcome {
  const isRoot = deps.isRoot ?? realIsRoot;
  rmSync(caddyfilePath(), { force: true });
  rmSync(stagedServicePath(), { force: true });
  if (!isRoot()) {
    return { kind: "needs-root", sudoCommands: sudoRemoveCommands() };
  }
  removeService(deps.installer);
  return { kind: "removed" };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/deprovision-selfhosted.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Route `deprovision` by mode in `src/index.ts`**

상단 import 추가:

```ts
import { runDeprovisionSelfHosted } from "./commands/deprovision-selfhosted.js";
import { loadConfig } from "./lib/config.js";
```

(`loadConfig`가 이미 다른 곳에서 import돼 있으면 중복 추가하지 말 것.)

`deprovision` action(현행 164행 `.action((opts) => {`) 본문 `try {` 직후에 self-hosted 분기를 삽입:

```ts
    try {
      if (loadConfig()?.serveRoot) {
        const outcome = runDeprovisionSelfHosted();
        if (outcome.kind === "needs-root") {
          console.log("Run these as root to remove the Caddy service:\n");
          for (const cmd of outcome.sudoCommands) console.log(`  ${cmd}`);
        } else {
          console.log(
            "Self-hosted Caddy service removed. Published files and the Caddy binary were kept.",
          );
        }
        return;
      }
      runDeprovision({
        dir: opts.dir,
```

(이후 기존 terraform `runDeprovision(...)` 호출·`console.log("Domain infrastructure destroyed...")`는 그대로 둔다.)

- [ ] **Step 6: Run the full suite + typecheck + build**

Run: `npx vitest run` → Expected: 전체 스위트 PASS.
Run: `npm run typecheck` → Expected: no errors.
Run: `npm run build` → Expected: `tsc` emits `dist/` without errors.

- [ ] **Step 7: Commit**

```bash
git add src/commands/deprovision-selfhosted.ts src/index.ts test/deprovision-selfhosted.test.ts
git commit -m "feat: deprovision routes self-hosted to service teardown (keeps files)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Self-Review (spec 대비)

**Spec coverage:**
- 플랫폼 감지 → Caddy 다운로드 URL → Task 1 ✓
- launchd/systemd 서비스 파일 생성 → Task 3 ✓
- Caddyfile 기록(`caddySnippet` 재사용, 도메인 시 auto-HTTPS) → Task 5 (writeFile) + `snippet.ts` 재사용 ✓
- 다운로드(재사용/플랫폼 감지)·설치·구동 → Task 4 `downloadCaddy`/`installService` + Task 5 배선 ✓
- 시스템 서비스 등록(재부팅 생존) → Task 3(`RunAtLoad`/`KeepAlive`/`WantedBy`) + Task 4(`installService`) ✓
- root 아니면 정확한 sudo 명령 출력·중단 → Task 4 `sudoInstallCommands` + Task 5 `needs-root` ✓
- nginx는 자동설치 대상 아님(스니펫 폴백) → Task 5 `kind: "snippet"` ✓
- `deprovision` self-hosted 라우팅(서비스만, serveRoot·바이너리 보존) → Task 6 ✓
- 미지원 플랫폼(Windows) 명확 에러 → Task 1 `detectPlatform` ✓
- `--install` 가산적(Phase 1 무회귀) → Task 5 배선이 `opts.install` 분기로만 추가 ✓
- CI 무네트워크·무root → 모든 I/O가 주입 `Deps` 뒤; 테스트는 fake 주입 ✓

**Placeholder scan:** 모든 스텝에 실제 코드·명령·기대 출력 포함. "TBD"/"적절히 처리" 없음 ✓

**Type consistency:** `Deps`·`Platform`·`InstallOutcome`·`SelfHostedDeprovisionOutcome`·`ServiceOpts` 시그니처가 정의 Task와 소비 Task에서 일치. `stagedServicePath`/`systemServicePath`/`caddyfilePath`/`caddyBinDest`는 Task 4에서 정의되고 Task 5·6·테스트에서 동일 이름으로 사용 ✓

**검증 유보(구현 중 확인):** Caddy 다운로드 URL 형식과 systemd 지시자는 공식 문서(`caddyserver.com/api/download`, `caddyserver/dist/init/caddy.service`)로 이미 확인함. `launchctl bootstrap/bootout` 인자 형식은 macOS(Darwin 25.x)에서 실검증 권장.

## References

- Spec: [2026-07-03-self-hosted-mode-phase2-design.md](../specs/2026-07-03-self-hosted-mode-phase2-design.md)
- Phase 1: [plan](2026-07-03-self-hosted-mode.md), [spec](../specs/2026-07-03-self-hosted-mode-design.md)
- 공식: Caddy systemd unit(`github.com/caddyserver/dist/blob/master/init/caddy.service`), 다운로드 API(`caddyserver.com/api/download?os=&arch=`)
- 패턴 원본: `src/lib/terraform.ts`(shell-out 경계), `src/lib/snippet.ts`(`caddySnippet` 재사용), `src/lib/which.ts`(`onPath`)
