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
