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
});
