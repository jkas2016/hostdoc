import { describe, it, expect } from "vitest";
import { detectPlatform, caddyDownloadUrl } from "../src/lib/platform.js";

describe("detectPlatform", () => {
  it("maps darwin + arm64", () => {
    expect(detectPlatform("darwin", "arm64")).toEqual({ os: "darwin", arch: "arm64" });
  });
  it("maps linux + x64 to amd64", () => {
    expect(detectPlatform("linux", "x64")).toEqual({ os: "linux", arch: "amd64" });
  });
  it("throws a Phase 3 error for win32", () => {
    expect(() => detectPlatform("win32", "x64")).toThrow(/Phase 3|not supported/i);
  });
  it("throws for an unsupported arch", () => {
    expect(() => detectPlatform("linux", "ia32")).toThrow(/arch/i);
  });
});

describe("caddyDownloadUrl", () => {
  it("builds the official download URL from os + arch", () => {
    expect(caddyDownloadUrl({ os: "linux", arch: "amd64" })).toBe(
      "https://caddyserver.com/api/download?os=linux&arch=amd64",
    );
  });
});
