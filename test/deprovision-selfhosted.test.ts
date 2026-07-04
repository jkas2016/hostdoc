import { describe, it, expect, beforeEach } from "vitest";
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { runDeprovisionSelfHosted } from "../src/commands/deprovision-selfhosted.js";
import { caddyfilePath, stagedServicePath, systemServicePath } from "../src/lib/installer.js";

const plat = { os: "linux", arch: "amd64" } as const;

// XDG_CONFIG_HOME is repointed to a temp dir by test/setup-env.ts.
beforeEach(() => {
  const cfDir = dirname(caddyfilePath());
  mkdirSync(cfDir, { recursive: true });
  writeFileSync(caddyfilePath(), "example.com {\n}\n");
  writeFileSync(stagedServicePath(plat), "unit\n");
});

describe("runDeprovisionSelfHosted", () => {
  it("removes user-owned files and returns sudo commands when not root", () => {
    const out = runDeprovisionSelfHosted({ isPrivileged: () => false, plat });
    expect(existsSync(caddyfilePath())).toBe(false); // user file removed
    expect(existsSync(stagedServicePath(plat))).toBe(false);
    expect(out.kind).toBe("needs-privilege");
    if (out.kind === "needs-privilege") {
      expect(out.privilegedCommands.some((c) => c.includes("rm "))).toBe(true);
      expect(out.privilegedCommands.some((c) => c.includes(systemServicePath(plat)))).toBe(true);
    }
  });

  it("removes the system service directly when root", () => {
    const calls: string[][] = [];
    const out = runDeprovisionSelfHosted({
      isPrivileged: () => true,
      plat,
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

describe("runDeprovisionSelfHosted (windows)", () => {
  const win = { os: "windows", arch: "amd64" } as const;
  beforeEach(() => {
    mkdirSync(dirname(stagedServicePath(win)), { recursive: true });
    writeFileSync(stagedServicePath(win), "<service/>\n"); // caddy-service.xml
    mkdirSync(dirname(caddyfilePath()), { recursive: true });
    writeFileSync(caddyfilePath(), "127.0.0.1:8087 {\n}\n");
  });

  it("keeps the xml so the emitted stop/uninstall commands still work when not admin", () => {
    const out = runDeprovisionSelfHosted({ isPrivileged: () => false, plat: win });
    expect(out.kind).toBe("needs-privilege");
    if (out.kind === "needs-privilege") {
      expect(out.privilegedCommands.join("\n")).toMatch(/caddy-service\.exe" uninstall/);
    }
    // WinSW loads caddy-service.xml for every command — it must NOT be pre-deleted,
    // or the stop/uninstall commands we just told the user to run would fail.
    expect(existsSync(stagedServicePath(win))).toBe(true);
  });

  it("tears the service down BEFORE removing the xml when admin", () => {
    let xmlPresentDuringTeardown: boolean | undefined;
    const out = runDeprovisionSelfHosted({
      isPrivileged: () => true,
      plat: win,
      installer: {
        exists: () => true,
        run: (_cmd, args) => {
          if (args.includes("stop") || args.includes("uninstall")) {
            xmlPresentDuringTeardown = existsSync(stagedServicePath(win));
          }
        },
      },
    });
    expect(out.kind).toBe("removed");
    // WinSW stop/uninstall must run while the xml still exists, then the files go.
    expect(xmlPresentDuringTeardown).toBe(true);
    expect(existsSync(stagedServicePath(win))).toBe(false);
    expect(existsSync(caddyfilePath())).toBe(false);
  });
});
