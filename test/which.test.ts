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
