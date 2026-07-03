import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPublish } from "../src/commands/publish.js";
import { listDocs } from "../src/commands/list.js";
import { runRm } from "../src/commands/rm.js";

let src: string, serve: string;
const ENV = ["HOSTDOC_SERVE_ROOT", "HOSTDOC_HOST", "HOSTDOC_BUCKET", "HOSTDOC_REGION", "XDG_CONFIG_HOME"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  src = mkdtempSync(join(tmpdir(), "sf-src-"));
  serve = mkdtempSync(join(tmpdir(), "sf-serve-"));
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sf-cfg-"));
  process.env.HOSTDOC_SERVE_ROOT = serve;
  process.env.HOSTDOC_HOST = "docs.example.com"; // configured host → no network
});
afterEach(() => {
  rmSync(src, { recursive: true, force: true });
  rmSync(serve, { recursive: true, force: true });
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe("self-hosted end-to-end", () => {
  it("publishes to the serve root and returns a host-based URL", async () => {
    writeFileSync(join(src, "index.html"), "<title>Hi</title>");
    const url = await runPublish({ path: src, slug: "doc1" });
    expect(url).toBe("http://docs.example.com/doc1/");
    expect(existsSync(join(serve, "doc1", "index.html"))).toBe(true);
    expect(existsSync(join(serve, "_meta", "doc1.json"))).toBe(true);
  });

  it("list returns published docs with the host URL", async () => {
    writeFileSync(join(src, "index.html"), "<title>Hi</title>");
    await runPublish({ path: src, slug: "doc1" });
    const rows = await listDocs({});
    expect(rows.map((r) => r.code)).toContain("doc1");
    expect(rows[0].url).toBe("http://docs.example.com/doc1/");
  });

  it("rm deletes files from the serve root", async () => {
    writeFileSync(join(src, "index.html"), "<title>Hi</title>");
    await runPublish({ path: src, slug: "doc1" });
    await runRm({ id: "doc1", yes: true });
    expect(existsSync(join(serve, "doc1", "index.html"))).toBe(false);
    expect(existsSync(join(serve, "_meta", "doc1.json"))).toBe(false);
  });
});
