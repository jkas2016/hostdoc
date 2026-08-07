import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { gzipSync } from "node:zlib";
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { runInsight } from "../src/commands/insight.js";

const s3mock = mockClient(S3Client);

const LOG =
  "#Version: 1.0\n" +
  "#Fields: date time c-ip cs-uri-stem sc-status cs(User-Agent) x-edge-result-type\n" +
  "2026-07-11\t00:00:00\t1.1.1.1\t/abc/index.html\t200\tMozilla%2F5.0\tHit\n" +
  "2026-07-11\t00:00:01\t2.2.2.2\t/abc/index.html\t200\tMozilla%2F5.0\tHit\n" +
  "2026-07-11\t00:00:02\t9.9.9.9\t/abc/style.css\t200\tMozilla%2F5.0\tHit\n";

function gzBody() {
  const buf = gzipSync(Buffer.from(LOG));
  return { transformToByteArray: async () => new Uint8Array(buf) } as any;
}

beforeEach(() => {
  s3mock.reset();
  process.env.HOSTDOC_DOMAIN = "shared.example.com";
  process.env.HOSTDOC_DISTRIBUTION = "DIST1";
  process.env.HOSTDOC_BUCKET = "content-bucket";
  process.env.HOSTDOC_REGION = "us-east-1";
  process.env.HOSTDOC_LOG_BUCKET = "log-bucket";
});
afterEach(() => {
  for (const k of [
    "HOSTDOC_DOMAIN",
    "HOSTDOC_DISTRIBUTION",
    "HOSTDOC_BUCKET",
    "HOSTDOC_REGION",
    "HOSTDOC_LOG_BUCKET",
  ])
    delete process.env[k];
});

describe("runInsight", () => {
  it("aggregates hits + unique visitors from gzipped logs", async () => {
    s3mock
      .on(ListObjectsV2Command)
      .resolves({ Contents: [{ Key: "DIST1/2026/07/11/00/a.gz" }], IsTruncated: false });
    s3mock.on(GetObjectCommand).resolves({ Body: gzBody() });

    const out = await runInsight({ code: "abc" });
    expect(out).toMatch(/hits\s+2/);
    expect(out).toMatch(/unique visitors\s+~2/);
    expect(out).toMatch(/abc/);
  });

  it("errors clearly when the resolved mode is not cloudfront", async () => {
    delete process.env.HOSTDOC_DOMAIN;
    delete process.env.HOSTDOC_DISTRIBUTION;
    await expect(runInsight({ code: "abc" })).rejects.toThrow(/cloudfront/i);
  });

  it("hints re-provision when no log bucket is configured", async () => {
    delete process.env.HOSTDOC_LOG_BUCKET;
    await expect(runInsight({ code: "abc" })).rejects.toThrow(/provision/i);
  });

  it("rejects a non-positive-integer --days value", async () => {
    await expect(runInsight({ code: "abc", days: NaN })).rejects.toThrow(
      /positive integer/i,
    );
  });
});
