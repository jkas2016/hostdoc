import { describe, it, expect, vi } from "vitest";
import type { Deps } from "../src/lib/installer.js";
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

const linux = { os: "linux", arch: "amd64" } as const;
const darwin = { os: "darwin", arch: "arm64" } as const;
const windows = { os: "windows", arch: "amd64" } as const;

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
    isAdmin: () => true,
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
    const out = await downloadCaddy(
      {
        whichCaddy: () => null,
        exists: () => false,
        fetchFn,
        mkdirp: () => {},
        writeFile: (p) => written.push(p),
        chmod: (p, m) => chmodded.push([p, m]),
      },
      linux,
    );
    expect(out.reused).toBe(false);
    expect(out.path).toMatch(/[\\/]\.local[\\/]bin[\\/]caddy$/);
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
    const cmds = privilegedInstallCommands(linux);
    expect(cmds.some((c) => c.includes("cp "))).toBe(true);
    expect(cmds.some((c) => c.includes("systemctl enable --now hostdoc-caddy"))).toBe(true);
  });
  it("remove commands reference disable + rm (linux)", () => {
    const cmds = privilegedRemoveCommands(linux);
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
