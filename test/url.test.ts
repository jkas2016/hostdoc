import { describe, it, expect } from "vitest";
import { websiteEndpoint, buildPublicUrl } from "../src/lib/url.js";
import type { Config } from "../src/lib/config.js";

describe("websiteEndpoint", () => {
  it("uses dash style for classic regions", () => {
    expect(websiteEndpoint("b", "us-east-1")).toBe(
      "http://b.s3-website-us-east-1.amazonaws.com",
    );
  });
  it("uses dot style for newer regions", () => {
    expect(websiteEndpoint("b", "ap-northeast-2")).toBe(
      "http://b.s3-website.ap-northeast-2.amazonaws.com",
    );
  });
});

describe("buildPublicUrl", () => {
  it("s3-website mode appends code with trailing slash", () => {
    const cfg: Config = {
      mode: "s3-website",
      bucket: "b",
      region: "us-east-1",
      websiteEndpoint: "http://b.s3-website-us-east-1.amazonaws.com",
    };
    expect(buildPublicUrl(cfg, "x7Kq2a")).toBe(
      "http://b.s3-website-us-east-1.amazonaws.com/x7Kq2a/",
    );
  });
  it("cloudfront mode uses https domain", () => {
    const cfg: Config = {
      mode: "cloudfront",
      bucket: "b",
      region: "us-east-1",
      distributionId: "E123",
      domain: "shared.example.com",
    };
    expect(buildPublicUrl(cfg, "abc")).toBe("https://shared.example.com/abc/");
  });

  it("self-hosted with a configured host uses http and appends the code", () => {
    const cfg: Config = { mode: "self-hosted", serveRoot: "/srv", host: "docs.example.com" };
    expect(buildPublicUrl(cfg, "abc")).toBe("http://docs.example.com/abc/");
  });
  it("self-hosted appends a non-standard port", () => {
    const cfg: Config = { mode: "self-hosted", serveRoot: "/srv", host: "1.2.3.4", port: 8080 };
    expect(buildPublicUrl(cfg, "abc")).toBe("http://1.2.3.4:8080/abc/");
  });
  it("self-hosted honors https scheme and omits the default 443", () => {
    const cfg: Config = { mode: "self-hosted", serveRoot: "/srv", host: "docs.example.com", scheme: "https", port: 443 };
    expect(buildPublicUrl(cfg, "abc")).toBe("https://docs.example.com/abc/");
  });
  it("self-hosted throws when the host is unresolved", () => {
    const cfg: Config = { mode: "self-hosted", serveRoot: "/srv" };
    expect(() => buildPublicUrl(cfg, "abc")).toThrow(/host/i);
  });
});
