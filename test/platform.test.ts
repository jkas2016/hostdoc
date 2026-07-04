import { describe, it, expect } from "vitest";
import { detectPlatform, caddyDownloadUrl, winswDownloadUrl } from "../src/lib/platform.js";

describe("detectPlatform", () => {
  it("maps darwin + arm64", () => {
    expect(detectPlatform("darwin", "arm64")).toEqual({ os: "darwin", arch: "arm64" });
  });
  it("maps linux + x64 to amd64", () => {
    expect(detectPlatform("linux", "x64")).toEqual({ os: "linux", arch: "amd64" });
  });
  it("maps win32 to windows (no longer throws)", () => {
    expect(detectPlatform("win32", "x64")).toEqual({ os: "windows", arch: "amd64" });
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
  it("builds a windows download URL", () => {
    expect(caddyDownloadUrl({ os: "windows", arch: "amd64" })).toBe(
      "https://caddyserver.com/api/download?os=windows&arch=amd64",
    );
  });
});

describe("winswDownloadUrl", () => {
  it("targets the pinned v2.x x64 asset (no arm64 build exists)", () => {
    expect(winswDownloadUrl({ os: "windows", arch: "amd64" })).toBe(
      "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe",
    );
    expect(winswDownloadUrl({ os: "windows", arch: "arm64" })).toBe(
      "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe",
    );
  });
});
