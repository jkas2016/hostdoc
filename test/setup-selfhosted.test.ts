import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseServer, runSetupSelfHosted } from "../src/commands/setup-selfhosted.js";
import { loadConfig } from "../src/lib/config.js";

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
