import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseServer,
  runSetupSelfHosted,
  runInstallSelfHosted,
} from "../src/commands/setup-selfhosted.js";
import { loadConfig } from "../src/lib/config.js";
import { caddyfilePath, stagedServicePath } from "../src/lib/installer.js";

describe("chooseServer", () => {
  it("defaults to caddy", () => expect(chooseServer({ nginxDetected: false })).toBe("caddy"));
  it("uses nginx when detected", () => expect(chooseServer({ nginxDetected: true })).toBe("nginx"));
  it("uses nginx when explicitly requested", () => expect(chooseServer({ nginx: true, nginxDetected: false })).toBe("nginx"));
  it("--caddy forces caddy even if nginx is detected", () => expect(chooseServer({ caddy: true, nginxDetected: true })).toBe("caddy"));
});

describe("runSetupSelfHosted", () => {
  let dir: string, serve: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sf-setup-cfg-"));
    serve = join(mkdtempSync(join(tmpdir(), "sf-setup-")), "www"); // not yet created
    process.env.XDG_CONFIG_HOME = dir;
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.XDG_CONFIG_HOME; });

  it("creates the serve root, saves self-hosted config, and returns a Caddy snippet by default", () => {
    const out = runSetupSelfHosted({ serveRoot: serve, host: "docs.example.com", nginxDetected: false });
    expect(existsSync(serve)).toBe(true);
    expect(out.server).toBe("caddy");
    expect(out.snippet).toContain("respond @hidden 403");
    expect(out.warning).toMatch(/exposure/i);
    expect(loadConfig()).toMatchObject({ mode: "self-hosted", serveRoot: serve, host: "docs.example.com" });
  });

  it("returns an nginx snippet when --nginx is set", () => {
    const out = runSetupSelfHosted({ serveRoot: serve, nginx: true, nginxDetected: false });
    expect(out.server).toBe("nginx");
    expect(out.snippet).toContain("location ~ ^/_ { return 403; }");
  });
});

describe("runInstallSelfHosted", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sf-install-cfg-"));
    process.env.XDG_CONFIG_HOME = dir;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.XDG_CONFIG_HOME;
  });

  function serveRoot(): string {
    return mkdtempSync(join(tmpdir(), "sf-serve-"));
  }

  const reuse = {
    installer: { whichCaddy: () => "/usr/bin/caddy" },
    isPrivileged: () => false,
    plat: { os: "linux", arch: "amd64" } as const,
  };

  it("nginx choice falls back to a manual snippet (no install)", async () => {
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), nginx: true, nginxDetected: false },
      reuse,
    );
    expect(out.kind).toBe("snippet");
    if (out.kind === "snippet") expect(out.snippet).toContain("server {");
  });

  it("non-root Caddy install stages files and returns privileged commands", async () => {
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), host: "docs.example.com", nginxDetected: false },
      reuse,
    );
    expect(out.kind).toBe("needs-privilege");
    if (out.kind === "needs-privilege") {
      expect(out.caddyBin).toBe("/usr/bin/caddy");
      expect(out.privilegedCommands.join("\n")).toMatch(/cp .*(hostdoc-caddy\.service|com\.hostdoc\.caddy\.plist)/);
    }
    // Caddyfile + staged service file were written (user-writable), config saved.
    expect(existsSync(caddyfilePath())).toBe(true);
    expect(readFileSync(caddyfilePath(), "utf8")).toContain("docs.example.com");
    expect(existsSync(stagedServicePath(reuse.plat))).toBe(true);
  });

  it("root Caddy install runs installService", async () => {
    const calls: string[][] = [];
    const out = await runInstallSelfHosted(
      { serveRoot: serveRoot(), nginxDetected: false },
      {
        isPrivileged: () => true,
        plat: { os: "linux", arch: "amd64" },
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
});
