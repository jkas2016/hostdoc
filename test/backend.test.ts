import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Backend, LocalFsBackend } from "../src/lib/backend.js";

const s3mock = mockClient(S3Client);
beforeEach(() => s3mock.reset());

describe("S3Backend", () => {
  it("put issues a PutObjectCommand with the bucket + key", async () => {
    s3mock.on(PutObjectCommand).resolves({});
    const be = new S3Backend(new S3Client({ region: "us-east-1" }), "b");
    await be.put("abc/index.html", Buffer.from("x"), "text/html");
    const call = s3mock.commandCalls(PutObjectCommand)[0];
    expect(call.args[0].input.Bucket).toBe("b");
    expect(call.args[0].input.Key).toBe("abc/index.html");
  });

  it("list returns keys under the prefix", async () => {
    s3mock
      .on(ListObjectsV2Command)
      .resolves({ KeyCount: 1, Contents: [{ Key: "abc/index.html" }] });
    const be = new S3Backend(new S3Client({ region: "us-east-1" }), "b");
    expect(await be.list("abc/")).toEqual(["abc/index.html"]);
  });

  it("exists is true when the prefix has objects", async () => {
    s3mock.on(ListObjectsV2Command).resolves({ KeyCount: 1 });
    const be = new S3Backend(new S3Client({ region: "us-east-1" }), "b");
    expect(await be.exists("abc/")).toBe(true);
  });

  it("delete issues DeleteObjectsCommand", async () => {
    s3mock.on(DeleteObjectsCommand).resolves({});
    const be = new S3Backend(new S3Client({ region: "us-east-1" }), "b");
    await be.delete(["abc/index.html"]);
    expect(s3mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1);
  });

  it("getJson parses the object body", async () => {
    s3mock.on(GetObjectCommand).resolves({
      Body: { transformToString: async () => JSON.stringify({ code: "abc" }) },
    } as never);
    const be = new S3Backend(new S3Client({ region: "us-east-1" }), "b");
    expect(await be.getJson<{ code: string }>("_meta/abc.json")).toEqual({ code: "abc" });
  });
});

describe("LocalFsBackend", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "sf-fs-")); });
  // afterEach cleanup is best-effort; tmp dirs are disposable.

  it("put writes the file at the key path (nested dirs created)", async () => {
    const be = new LocalFsBackend(root);
    await be.put("abc/assets/a.css", Buffer.from("body{}"), "text/css");
    expect(existsSync(join(root, "abc", "assets", "a.css"))).toBe(true);
  });

  it("list returns posix keys under the prefix", async () => {
    const be = new LocalFsBackend(root);
    await be.put("abc/index.html", Buffer.from("x"), "text/html");
    await be.put("_meta/abc.json", Buffer.from("{}"), "application/json");
    expect(await be.list("abc/")).toEqual(["abc/index.html"]);
    expect(await be.list("_meta/")).toEqual(["_meta/abc.json"]);
  });

  it("exists reflects presence under a prefix", async () => {
    const be = new LocalFsBackend(root);
    expect(await be.exists("abc/")).toBe(false);
    await be.put("abc/index.html", Buffer.from("x"), "text/html");
    expect(await be.exists("abc/")).toBe(true);
  });

  it("list on a missing serve root returns []", async () => {
    const be = new LocalFsBackend(join(root, "nope"));
    expect(await be.list("abc/")).toEqual([]);
  });

  it("delete removes files and prunes empty parent dirs", async () => {
    const be = new LocalFsBackend(root);
    await be.put("abc/index.html", Buffer.from("x"), "text/html");
    await be.delete(["abc/index.html"]);
    expect(existsSync(join(root, "abc", "index.html"))).toBe(false);
    expect(existsSync(join(root, "abc"))).toBe(false); // pruned
    expect(existsSync(root)).toBe(true); // serve root kept
  });

  it("getJson reads and parses a JSON file", async () => {
    const be = new LocalFsBackend(root);
    await be.put("_meta/abc.json", Buffer.from(JSON.stringify({ code: "abc" })), "application/json");
    expect(await be.getJson<{ code: string }>("_meta/abc.json")).toEqual({ code: "abc" });
  });
});
