import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  configPath,
  infraDir,
  saveConfig,
  loadConfig,
  resolveConfig,
  type Config,
} from "../src/lib/config.js";

let dir: string;
const ENV_KEYS = [
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "HOSTDOC_BUCKET",
  "HOSTDOC_REGION",
  "HOSTDOC_DOMAIN",
  "HOSTDOC_DISTRIBUTION",
  "HOSTDOC_SERVE_ROOT",
  "HOSTDOC_HOST",
  "HOSTDOC_PORT",
  "HOSTDOC_SCHEME",
  "HOSTDOC_MODE",
  "HOSTDOC_LOG_BUCKET",
];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "sf-"));
  process.env.XDG_CONFIG_HOME = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("configPath", () => {
  it("is under XDG_CONFIG_HOME/hostdoc", () => {
    expect(configPath()).toBe(join(dir, "hostdoc", "config.json"));
  });
});

describe("infraDir", () => {
  it("is under XDG_STATE_HOME/hostdoc/infra when set", () => {
    process.env.XDG_STATE_HOME = dir;
    expect(infraDir()).toBe(join(dir, "hostdoc", "infra"));
  });
  it("falls back to ~/.local/state/hostdoc/infra (cwd-independent) when unset", () => {
    // XDG_STATE_HOME is deleted in beforeEach.
    const got = infraDir();
    expect(got).toBe(join(homedir(), ".local", "state", "hostdoc", "infra"));
    expect(got).not.toContain(process.cwd());
  });
});

describe("save/load", () => {
  it("round-trips a config", () => {
    const cfg: Config = {
      mode: "s3-website",
      bucket: "b",
      region: "us-east-1",
      websiteEndpoint: "http://b.s3-website-us-east-1.amazonaws.com",
    };
    saveConfig(cfg);
    expect(existsSync(configPath())).toBe(true);
    expect(loadConfig()).toEqual(cfg);
  });
  it("loadConfig returns null when absent", () => {
    expect(loadConfig()).toBeNull();
  });
  it("loadConfig throws a path-tagged error on corrupt JSON", () => {
    const p = configPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "{ not valid json");
    expect(() => loadConfig()).toThrow(new RegExp(p.replace(/[.\\]/g, "\\$&")));
  });
  it("loadConfig rejects a non-object JSON value (no silent undefined fields)", () => {
    const p = configPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "42");
    expect(() => loadConfig()).toThrow(/object/);
  });
});

describe("resolveConfig", () => {
  it("derives s3-website mode + endpoint from env bucket+region", () => {
    process.env.HOSTDOC_BUCKET = "envb";
    process.env.HOSTDOC_REGION = "us-east-1";
    const cfg = resolveConfig({});
    expect(cfg.mode).toBe("s3-website");
    expect(cfg.websiteEndpoint).toBe(
      "http://envb.s3-website-us-east-1.amazonaws.com",
    );
  });
  it("derives cloudfront mode from domain+distribution", () => {
    const cfg = resolveConfig({
      bucket: "b",
      region: "us-east-1",
      domain: "shared.example.com",
      distribution: "E1",
    });
    expect(cfg.mode).toBe("cloudfront");
    expect(cfg.domain).toBe("shared.example.com");
  });
  it("threads logBucket from the config file into a cloudfront config", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      domain: "d.example.com",
      distributionId: "E1",
      logBucket: "b-logs",
    });
    expect(resolveConfig({}).logBucket).toBe("b-logs");
  });
  it("lets HOSTDOC_LOG_BUCKET override the file logBucket", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      domain: "d.example.com",
      distributionId: "E1",
      logBucket: "file-logs",
    });
    process.env.HOSTDOC_LOG_BUCKET = "env-logs";
    expect(resolveConfig({}).logBucket).toBe("env-logs");
  });
  it("flags override the file", () => {
    saveConfig({
      mode: "s3-website",
      bucket: "fileb",
      region: "us-east-1",
      websiteEndpoint: "http://fileb.s3-website-us-east-1.amazonaws.com",
    });
    const cfg = resolveConfig({ bucket: "flagb" });
    expect(cfg.bucket).toBe("flagb");
  });
  it("throws a helpful error when nothing is configured", () => {
    expect(() => resolveConfig({})).toThrow(/hostdoc setup/);
  });
  it("rejects partial cloudfront config: domain without distribution (no silent s3-website downgrade)", () => {
    expect(() =>
      resolveConfig({ bucket: "b", region: "us-east-1", domain: "x.example.com" }),
    ).toThrow(/'domain' set without 'distributionId'/);
  });
  it("rejects partial cloudfront config: distribution without domain", () => {
    expect(() =>
      resolveConfig({ bucket: "b", region: "us-east-1", distribution: "E1" }),
    ).toThrow(/'distributionId' set without 'domain'/);
  });

  it("derives self-hosted mode from serveRoot", () => {
    const cfg = resolveConfig({ serveRoot: "/srv/www" });
    expect(cfg.mode).toBe("self-hosted");
    expect(cfg.serveRoot).toBe("/srv/www");
  });

  it("self-hosted carries host/port/scheme when set", () => {
    const cfg = resolveConfig({
      serveRoot: "/srv/www",
      host: "docs.example.com",
      port: 8080,
      scheme: "https",
    });
    expect(cfg).toMatchObject({
      mode: "self-hosted",
      host: "docs.example.com",
      port: 8080,
      scheme: "https",
    });
  });

  it("self-hosted reads serveRoot from env", () => {
    process.env.HOSTDOC_SERVE_ROOT = "/env/www";
    expect(resolveConfig({}).mode).toBe("self-hosted");
    expect(resolveConfig({}).serveRoot).toBe("/env/www");
  });

  it("rejects mixing serveRoot with AWS fields (ambiguous mode)", () => {
    expect(() =>
      resolveConfig({ serveRoot: "/srv/www", bucket: "b", region: "us-east-1" }),
    ).toThrow(/Ambiguous|self-hosted/i);
  });
});

describe("resolveConfig forced mode (--mode / HOSTDOC_MODE)", () => {
  it("forces s3-website over a cloudfront config file, warning about ignored fields", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      domain: "shared.example.com",
      distributionId: "E1",
    });
    const warnings: string[] = [];
    const cfg = resolveConfig(
      { mode: "s3-website" },
      { warn: (m) => warnings.push(m) },
    );
    expect(cfg.mode).toBe("s3-website");
    expect(cfg.websiteEndpoint).toBe(
      "http://b.s3-website-us-east-1.amazonaws.com",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/ignoring domain\/distribution/i);
  });

  it("reads forced mode from HOSTDOC_MODE env", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      domain: "d.example.com",
      distributionId: "E1",
    });
    process.env.HOSTDOC_MODE = "s3-website";
    // warn is stubbed: this case asserts mode resolution, not the ignored-field
    // warning (covered separately) — keep test output pristine.
    expect(resolveConfig({}, { warn: () => {} }).mode).toBe("s3-website");
  });

  it("--mode flag beats HOSTDOC_MODE env", () => {
    process.env.HOSTDOC_MODE = "self-hosted";
    const cfg = resolveConfig({ mode: "s3-website", bucket: "b", region: "us-east-1" });
    expect(cfg.mode).toBe("s3-website");
  });

  it("forced cloudfront without domain/distribution errors", () => {
    process.env.HOSTDOC_BUCKET = "b";
    process.env.HOSTDOC_REGION = "us-east-1";
    expect(() => resolveConfig({ mode: "cloudfront" })).toThrow(
      /requires domain and distributionId/i,
    );
  });

  it("forced s3-website without bucket/region errors", () => {
    expect(() => resolveConfig({ mode: "s3-website", serveRoot: "/srv" })).toThrow(
      /requires bucket and region/i,
    );
  });

  it("forces self-hosted and warns about ignored AWS fields", () => {
    const warnings: string[] = [];
    const cfg = resolveConfig(
      { mode: "self-hosted", serveRoot: "/srv/www", bucket: "b", region: "us-east-1" },
      { warn: (m) => warnings.push(m) },
    );
    expect(cfg.mode).toBe("self-hosted");
    expect(cfg.serveRoot).toBe("/srv/www");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/ignoring bucket\/region/i);
  });

  it("rejects an invalid forced mode value", () => {
    expect(() => resolveConfig({ mode: "foo" as never })).toThrow(/Invalid.*mode/i);
  });

  it("normalizes the forced mode value case-insensitively (flag)", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      domain: "d.example.com",
      distributionId: "E1",
    });
    const cfg = resolveConfig({ mode: "S3-Website" as never }, { warn: () => {} });
    expect(cfg.mode).toBe("s3-website");
  });

  it("normalizes the forced mode value case-insensitively (env)", () => {
    process.env.HOSTDOC_SERVE_ROOT = "/srv/www";
    process.env.HOSTDOC_MODE = "SELF-HOSTED";
    expect(resolveConfig({}).mode).toBe("self-hosted");
  });

  it("echoes the original (un-normalized) value in the invalid-mode error", () => {
    expect(() => resolveConfig({ mode: "Foo" as never })).toThrow(/'Foo'/);
  });
});

describe("resolveConfig shadow warning (higher-precedence bucket vs config domain)", () => {
  it("warns when an env bucket is shadowed by a config-file domain (cloudfront)", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "fileb",
      region: "us-east-1",
      domain: "shared.example.com",
      distributionId: "E1",
    });
    process.env.HOSTDOC_BUCKET = "envb";
    process.env.HOSTDOC_REGION = "us-east-1";
    const warnings: string[] = [];
    const cfg = resolveConfig({}, { warn: (m) => warnings.push(m) });
    expect(cfg.mode).toBe("cloudfront");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/--mode s3-website/);
  });

  it("warns when only an env region is shadowed by a config-file domain", () => {
    // bucket comes from the file (same precedence as domain, not shadowed);
    // only region is supplied at higher precedence. It is still ignored for
    // mode selection, so it must warn just like a shadowed bucket does.
    saveConfig({
      mode: "cloudfront",
      bucket: "fileb",
      region: "us-west-2",
      domain: "shared.example.com",
      distributionId: "E1",
    });
    process.env.HOSTDOC_REGION = "us-east-1";
    const warnings: string[] = [];
    const cfg = resolveConfig({}, { warn: (m) => warnings.push(m) });
    expect(cfg.mode).toBe("cloudfront");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/--mode s3-website/);
  });

  it("emits a single warning when both bucket and region are shadowed", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "fileb",
      region: "us-west-2",
      domain: "shared.example.com",
      distributionId: "E1",
    });
    process.env.HOSTDOC_BUCKET = "envb";
    process.env.HOSTDOC_REGION = "us-east-1";
    const warnings: string[] = [];
    resolveConfig({}, { warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
  });

  it("does not warn for a pure cloudfront config (all fields from file)", () => {
    saveConfig({
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      domain: "d.example.com",
      distributionId: "E1",
    });
    const warnings: string[] = [];
    resolveConfig({}, { warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(0);
  });

  it("does not warn for a pure s3-website config", () => {
    process.env.HOSTDOC_BUCKET = "b";
    process.env.HOSTDOC_REGION = "us-east-1";
    const warnings: string[] = [];
    resolveConfig({}, { warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(0);
  });

  it("does not warn for a self-hosted config", () => {
    process.env.HOSTDOC_SERVE_ROOT = "/srv/www";
    const warnings: string[] = [];
    resolveConfig({}, { warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(0);
  });
});
