import { describe, it, expect, vi } from "vitest";
import type { Deps } from "../src/lib/installer.js";
import {
  downloadCaddy,
  writeServiceFile,
  installService,
  removeService,
  privilegedInstallCommands,
  privilegedRemoveCommands,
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
