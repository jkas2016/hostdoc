import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { runPublish } from "../src/commands/publish.js";

const s3mock = mockClient(S3Client);
const cfMock = mockClient(CloudFrontClient);
let dir: string;
beforeEach(() => {
  s3mock.reset();
  s3mock.on(ListObjectsV2Command).resolves({ KeyCount: 0, Contents: [] });
  s3mock.on(PutObjectCommand).resolves({});
  cfMock.reset();
  cfMock.on(CreateInvalidationCommand).resolves({});
  dir = mkdtempSync(join(tmpdir(), "sf-pub-"));
  process.env.HOSTDOC_BUCKET = "b";
  process.env.HOSTDOC_REGION = "us-east-1";
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.HOSTDOC_BUCKET;
  delete process.env.HOSTDOC_REGION;
});

describe("runPublish", () => {
  it("uploads a folder under the slug and returns the URL", async () => {
    writeFileSync(join(dir, "index.html"), "<title>Hi</title>");
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "a.css"), "body{}");

    const url = await runPublish({ path: dir, slug: "doc1" });
    expect(url).toBe("http://b.s3-website-us-east-1.amazonaws.com/doc1/");

    const puts = s3mock
      .commandCalls(PutObjectCommand)
      .map((c) => c.args[0].input.Key);
    expect(puts).toContain("doc1/index.html");
    expect(puts).toContain("doc1/assets/a.css");
    expect(puts).toContain("_meta/doc1.json");
  });

  it("rejects an invalid slug", async () => {
    writeFileSync(join(dir, "index.html"), "x");
    await expect(runPublish({ path: dir, slug: "Bad Slug" })).rejects.toThrow(
      /slug/i,
    );
  });

  it("refuses to overwrite an existing slug without --force", async () => {
    s3mock.on(ListObjectsV2Command).resolves({ KeyCount: 1, Contents: [{ Key: "doc1/index.html" }] });
    writeFileSync(join(dir, "index.html"), "x");
    await expect(runPublish({ path: dir, slug: "doc1" })).rejects.toThrow(/force/);
  });

  it("dry-run with a slug returns the URL and makes zero AWS calls", async () => {
    writeFileSync(join(dir, "index.html"), "x");
    const url = await runPublish({ path: dir, slug: "doc1", dryRun: true });
    expect(url).toBe("http://b.s3-website-us-east-1.amazonaws.com/doc1/");
    expect(s3mock.commandCalls(ListObjectsV2Command)).toHaveLength(0);
    expect(s3mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it("dry-run without a slug returns a well-formed URL and makes zero AWS calls", async () => {
    writeFileSync(join(dir, "index.html"), "x");
    const url = await runPublish({ path: dir, dryRun: true });
    expect(url).toMatch(
      /^http:\/\/b\.s3-website-us-east-1\.amazonaws\.com\/[0-9a-zA-Z]{7}\/$/,
    );
    expect(s3mock.commandCalls(ListObjectsV2Command)).toHaveLength(0);
    expect(s3mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it("dry-run still rejects a structurally invalid slug", async () => {
    writeFileSync(join(dir, "index.html"), "x");
    await expect(
      runPublish({ path: dir, slug: "Bad Slug", dryRun: true }),
    ).rejects.toThrow(/slug/i);
  });

  it("threads the mode override so --mode forces s3-website over a cloudfront config", async () => {
    // ambient config is cloudfront (env domain+distribution on top of bucket+region)
    process.env.HOSTDOC_DOMAIN = "shared.example.com";
    process.env.HOSTDOC_DISTRIBUTION = "DIST1";
    writeFileSync(join(dir, "index.html"), "x");

    const url = await runPublish({
      path: dir,
      slug: "doc1",
      dryRun: true,
      mode: "s3-website",
    });
    // without the mode override reaching resolveConfig this would be the
    // cloudfront URL https://shared.example.com/doc1/
    expect(url).toBe("http://b.s3-website-us-east-1.amazonaws.com/doc1/");

    delete process.env.HOSTDOC_DOMAIN;
    delete process.env.HOSTDOC_DISTRIBUTION;
  });

  it("threads a bucket override through to resolveConfig", async () => {
    // A --bucket flag (highest precedence) must reach resolveConfig and win
    // over the ambient env bucket. Guards against publish dropping an Overrides
    // field on its way to resolveConfig.
    writeFileSync(join(dir, "index.html"), "x");
    const url = await runPublish({
      path: dir,
      slug: "doc1",
      dryRun: true,
      bucket: "override-b",
    });
    expect(url).toBe("http://override-b.s3-website-us-east-1.amazonaws.com/doc1/");
  });

  it("invalidates /<code>/* when overwriting in cloudfront mode", async () => {
    process.env.HOSTDOC_DOMAIN = "shared.example.com";
    process.env.HOSTDOC_DISTRIBUTION = "DIST1";
    s3mock.on(ListObjectsV2Command).resolves({
      KeyCount: 1,
      Contents: [{ Key: "doc1/index.html" }],
      IsTruncated: false,
    });
    writeFileSync(join(dir, "index.html"), "x");

    await runPublish({ path: dir, slug: "doc1", force: true });

    const calls = cfMock.commandCalls(CreateInvalidationCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.InvalidationBatch?.Paths?.Items).toEqual([
      "/doc1/*",
    ]);

    delete process.env.HOSTDOC_DOMAIN;
    delete process.env.HOSTDOC_DISTRIBUTION;
  });

  it("does not invalidate on a fresh publish (no overwrite)", async () => {
    process.env.HOSTDOC_DOMAIN = "shared.example.com";
    process.env.HOSTDOC_DISTRIBUTION = "DIST1";
    writeFileSync(join(dir, "index.html"), "x");

    await runPublish({ path: dir, slug: "fresh1" });

    expect(cfMock.commandCalls(CreateInvalidationCommand)).toHaveLength(0);

    delete process.env.HOSTDOC_DOMAIN;
    delete process.env.HOSTDOC_DISTRIBUTION;
  });

  it("writes no meta and does not invalidate when an upload fails", async () => {
    process.env.HOSTDOC_DOMAIN = "shared.example.com";
    process.env.HOSTDOC_DISTRIBUTION = "DIST1";
    // existing keys → overwrite path would invalidate on success
    s3mock.on(ListObjectsV2Command).resolves({
      KeyCount: 1,
      Contents: [{ Key: "doc1/index.html" }],
      IsTruncated: false,
    });
    s3mock.on(PutObjectCommand).rejects(new Error("network down"));
    writeFileSync(join(dir, "index.html"), "x");
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "a.css"), "body{}");

    await expect(
      runPublish({ path: dir, slug: "doc1", force: true }),
    ).rejects.toThrow(/network down/);

    const puts = s3mock
      .commandCalls(PutObjectCommand)
      .map((c) => c.args[0].input.Key);
    expect(puts).not.toContain("_meta/doc1.json");
    expect(cfMock.commandCalls(CreateInvalidationCommand)).toHaveLength(0);

    delete process.env.HOSTDOC_DOMAIN;
    delete process.env.HOSTDOC_DISTRIBUTION;
  });

  it("uploads under a nested slug and returns the nested URL", async () => {
    writeFileSync(join(dir, "index.html"), "<title>Hi</title>");
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "a.css"), "body{}");

    const url = await runPublish({ path: dir, slug: "team/q1/report" });
    expect(url).toBe("http://b.s3-website-us-east-1.amazonaws.com/team/q1/report/");

    const puts = s3mock
      .commandCalls(PutObjectCommand)
      .map((c) => c.args[0].input.Key);
    expect(puts).toContain("team/q1/report/index.html");
    expect(puts).toContain("team/q1/report/assets/a.css");
    expect(puts).toContain("_meta/team/q1/report.json");
  });

  it("returns the nested URL and invalidates the nested prefix in cloudfront mode", async () => {
    process.env.HOSTDOC_DOMAIN = "shared.example.com";
    process.env.HOSTDOC_DISTRIBUTION = "DIST1";
    s3mock.on(ListObjectsV2Command).resolves({
      KeyCount: 1,
      Contents: [{ Key: "team/q1/report/index.html" }],
      IsTruncated: false,
    });
    writeFileSync(join(dir, "index.html"), "x");

    const url = await runPublish({ path: dir, slug: "team/q1/report", force: true });
    expect(url).toBe("https://shared.example.com/team/q1/report/");

    const calls = cfMock.commandCalls(CreateInvalidationCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.InvalidationBatch?.Paths?.Items).toEqual([
      "/team/q1/report/*",
    ]);

    delete process.env.HOSTDOC_DOMAIN;
    delete process.env.HOSTDOC_DISTRIBUTION;
  });

  it.each(["team/_x", "../etc", "a//b"])(
    "rejects an invalid nested slug %j and uploads nothing",
    async (slug) => {
      writeFileSync(join(dir, "index.html"), "x");
      await expect(runPublish({ path: dir, slug })).rejects.toThrow(/slug/i);
      expect(s3mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    },
  );

  it("force-overwrite deletes nested child sidecars and rewrites its own", async () => {
    writeFileSync(join(dir, "index.html"), "<title>Hi</title>");
    s3mock
      .on(ListObjectsV2Command, { Prefix: "team/" })
      .resolves({ KeyCount: 1, Contents: [{ Key: "team/index.html" }], IsTruncated: false });
    s3mock
      .on(ListObjectsV2Command, { Prefix: "_meta/team/" })
      .resolves({ Contents: [{ Key: "_meta/team/q1/report.json" }], IsTruncated: false });
    s3mock.on(DeleteObjectsCommand).resolves({});

    await runPublish({ path: dir, slug: "team", force: true });

    const deleted = s3mock
      .commandCalls(DeleteObjectsCommand)
      .flatMap((c) => c.args[0].input.Delete?.Objects?.map((o) => o.Key) ?? []);
    expect(deleted).toContain("team/index.html");
    expect(deleted).toContain("_meta/team/q1/report.json");
    expect(deleted).not.toContain("_meta/team.json"); // own sidecar is rewritten, not deleted

    const putKeys = s3mock
      .commandCalls(PutObjectCommand)
      .map((c) => c.args[0].input.Key);
    expect(putKeys).toContain("_meta/team.json");
  });

  it("force-overwrite with no nested children deletes no extra sidecars", async () => {
    writeFileSync(join(dir, "index.html"), "<title>Hi</title>");
    s3mock
      .on(ListObjectsV2Command, { Prefix: "team/" })
      .resolves({ KeyCount: 1, Contents: [{ Key: "team/index.html" }], IsTruncated: false });
    s3mock
      .on(ListObjectsV2Command, { Prefix: "_meta/team/" })
      .resolves({ Contents: [], IsTruncated: false });
    s3mock.on(DeleteObjectsCommand).resolves({});

    await runPublish({ path: dir, slug: "team", force: true });

    const deleted = s3mock
      .commandCalls(DeleteObjectsCommand)
      .flatMap((c) => c.args[0].input.Delete?.Objects?.map((o) => o.Key) ?? []);
    expect(deleted).toEqual(["team/index.html"]);
  });
});
