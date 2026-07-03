import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { detectPublicIp, ensureHost } from "../src/lib/host.js";
import type { Config } from "../src/lib/config.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function mockFetchOnce(text: string) {
  globalThis.fetch = vi.fn(async () => ({ ok: true, text: async () => text })) as never;
}

describe("detectPublicIp", () => {
  it("returns the trimmed IP from the echo service", async () => {
    mockFetchOnce("203.0.113.7\n");
    expect(await detectPublicIp()).toBe("203.0.113.7");
  });

  it("throws a helpful error when all services fail", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as never;
    await expect(detectPublicIp()).rejects.toThrow(/host/i);
  });
});

describe("ensureHost", () => {
  it("no-ops for cloud modes", async () => {
    const cfg: Config = { mode: "s3-website", bucket: "b", region: "us-east-1" };
    expect(await ensureHost(cfg)).toBe(cfg);
  });

  it("returns cfg unchanged when self-hosted host is already set", async () => {
    const cfg: Config = { mode: "self-hosted", serveRoot: "/srv", host: "docs.example.com" };
    expect(await ensureHost(cfg)).toBe(cfg);
  });

  it("detects the public IP and warns when host is unset", async () => {
    mockFetchOnce("203.0.113.7");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg: Config = { mode: "self-hosted", serveRoot: "/srv" };
    const out = await ensureHost(cfg);
    expect(out.host).toBe("203.0.113.7");
    expect(out.scheme).toBe("http");
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/IP/));
  });
});
