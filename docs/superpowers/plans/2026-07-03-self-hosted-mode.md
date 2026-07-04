# self-hosted 모드 (Phase 1 MVP) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** hostdoc에 세 번째 호스팅 모드 `self-hosted`를 추가해, 로컬 웹서버가 서빙하는 디렉토리에 발행하고 내 호스트/공인 IP 기반 지속 링크를 반환한다.

**Architecture:** publish/list/rm의 S3 결합을 5-연산 `StorageBackend` 인터페이스로 추상화(`S3Backend`=현행 무회귀 래핑, `LocalFsBackend`=serveRoot fs). Config는 `serveRoot` 판별자로 `self-hosted`를 파생하고, 호스트는 설정값 우선·미설정 시 공인 IP 자동감지(경고)로 `buildPublicUrl` 직전에 한 번 확정한다. `_meta` 보호·index rewrite는 수동 웹서버 설정 스니펫(Caddy 기본/nginx 옵션)으로 제공한다.

**Tech Stack:** TypeScript(ESM, `.js` 확장자 import), Node 18+(global `fetch`), Commander, Vitest, aws-sdk-client-mock.

## Global Constraints

- ESM: `.ts` 소스의 상대 import는 `.js` 확장자 필수 (`./lib/backend.js`).
- 빌드는 `tsc`(emit), 타입체크는 `tsgo`(`npm run typecheck`). 둘 다 통과해야 함.
- 테스트는 `vitest run`. **AWS 크레덴셜·Terraform·실네트워크 없이** 통과해야 함(CI 불변).
- 기존 `s3-website`·`cloudfront` 동작·테스트 무회귀가 전제. `src/lib/aws.ts`·`src/lib/cloudfront.ts`는 수정하지 않는다.
- Config 정밀도: `flags > HOSTDOC_* env > file`. mode는 파생만, 저장 안 함.
- StorageBackend key는 항상 posix `/` 구분자(`<code>/…`, `_meta/…`).
- 커밋 메시지 말미: `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.

---

### Task 1: StorageBackend 인터페이스 + S3Backend + makeBackend(클라우드 전용)

**Files:**
- Create: `src/lib/backend.ts`
- Test: `test/backend.test.ts`

**Interfaces:**
- Consumes: `src/lib/aws.ts`의 `makeS3/putObject/listKeys/existsPrefix/deleteKeys/getJson` (무수정), `Config`(`src/lib/config.ts`, 현행 타입).
- Produces:
  - `interface StorageBackend { put(key:string, body:Buffer, contentType:string):Promise<void>; list(prefix:string):Promise<string[]>; exists(prefix:string):Promise<boolean>; delete(keys:string[]):Promise<void>; getJson<T=unknown>(key:string):Promise<T>; }`
  - `class S3Backend implements StorageBackend`(생성자 `(s3: S3Client, bucket: string)`)
  - `function makeBackend(cfg: Config, opts: { profile?: string }): StorageBackend`

- [ ] **Step 1: Write the failing test**

Create `test/backend.test.ts`:

```ts
import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { S3Backend } from "../src/lib/backend.js";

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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/backend.test.ts`
Expected: FAIL — `Cannot find module '../src/lib/backend.js'`.

- [ ] **Step 3: Write minimal implementation**

Create `src/lib/backend.ts`:

```ts
import type { S3Client } from "@aws-sdk/client-s3";
import {
  makeS3,
  putObject,
  listKeys,
  existsPrefix,
  deleteKeys,
  getJson,
} from "./aws.js";
import type { Config } from "./config.js";

/** Minimal storage abstraction over the `<code>/…` + `_meta/…` keyspace. */
export interface StorageBackend {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  exists(prefix: string): Promise<boolean>;
  delete(keys: string[]): Promise<void>;
  getJson<T = unknown>(key: string): Promise<T>;
}

/** Wraps the existing S3 helpers, binding (client, bucket). No behavior change. */
export class S3Backend implements StorageBackend {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}
  put(key: string, body: Buffer, contentType: string): Promise<void> {
    return putObject(this.s3, this.bucket, key, body, contentType);
  }
  list(prefix: string): Promise<string[]> {
    return listKeys(this.s3, this.bucket, prefix);
  }
  exists(prefix: string): Promise<boolean> {
    return existsPrefix(this.s3, this.bucket, prefix);
  }
  delete(keys: string[]): Promise<void> {
    return deleteKeys(this.s3, this.bucket, keys);
  }
  getJson<T = unknown>(key: string): Promise<T> {
    return getJson<T>(this.s3, this.bucket, key);
  }
}

/** Pick a backend from the resolved config. Cloud modes only (self-hosted added later). */
export function makeBackend(cfg: Config, opts: { profile?: string }): StorageBackend {
  return new S3Backend(makeS3({ region: cfg.region, profile: opts.profile }), cfg.bucket);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/backend.test.ts` → Expected: PASS (5 tests).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/backend.ts test/backend.test.ts
git commit -m "feat: add StorageBackend interface + S3Backend wrapper

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: publish/list/rm를 백엔드 추상화로 리팩터 (무회귀)

**Files:**
- Modify: `src/commands/publish.ts`
- Modify: `src/commands/list.ts`
- Modify: `src/commands/rm.ts`
- Test: 기존 `test/publish.test.ts`, `test/list.test.ts`, `test/rm.test.ts` (수정 없이 통과)

**Interfaces:**
- Consumes: `makeBackend`, `StorageBackend`(Task 1).
- Produces: 커맨드가 `cfg.bucket`을 직접 참조하지 않는다(백엔드 내부로 이동). `uniqueCode(backend: StorageBackend): Promise<string>`.

- [ ] **Step 1: Run existing tests as the baseline (must stay green after refactor)**

Run: `npx vitest run test/publish.test.ts test/list.test.ts test/rm.test.ts`
Expected: PASS (baseline). 이 세 파일은 이번 태스크에서 **수정하지 않는다** — 리팩터가 관찰 가능 동작을 바꾸지 않았음을 증명하는 회귀 가드다.

- [ ] **Step 2: Refactor `src/commands/publish.ts`**

`import` 블록 상단(1–10행)을 아래로 교체 (aws.ts 직접 import와 `S3Client` 타입 import 제거):

```ts
import { readFile } from "node:fs/promises";
import { resolveConfig } from "../lib/config.js";
import { makeBackend, type StorageBackend } from "../lib/backend.js";
import { generateCode, isValidPath } from "../lib/code.js";
import { collectUploads, type Upload } from "../lib/walk.js";
import { buildMeta, metaKey, nestedMetaPrefix, extractTitle } from "../lib/meta.js";
import { buildPublicUrl } from "../lib/url.js";
import { makeCloudFront, invalidate } from "../lib/cloudfront.js";
import { mapLimit } from "../lib/concurrency.js";
```

`uniqueCode` (27–33행)을 backend 기반으로 교체:

```ts
async function uniqueCode(backend: StorageBackend): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = generateCode();
    if (!(await backend.exists(`${code}/`))) return code;
  }
  throw new Error("Could not generate a unique code after 5 attempts.");
}
```

`runPublish` 본문에서 S3 호출을 backend로 교체. `const s3 = makeS3(...)`를 `const backend = makeBackend(...)`로, 이후 각 호출을 치환:

```ts
export async function runPublish(args: PublishArgs): Promise<string> {
  const cfg = resolveConfig({
    bucket: args.bucket,
    region: args.region,
    domain: args.domain,
    distribution: args.distribution,
  });
  const backend = makeBackend(cfg, { profile: args.profile });
  const uploads = await collectUploads(args.path);

  let code: string;
  if (args.slug) {
    if (!isValidPath(args.slug)) {
      throw new Error(
        `Invalid slug "${args.slug}". Use lowercase letters, digits, and hyphens per path segment (each segment must start alphanumeric); "/" separates nested segments.`,
      );
    }
    if (!args.dryRun) {
      const exists = await backend.exists(`${args.slug}/`);
      if (exists && !args.force) {
        throw new Error(`Slug "${args.slug}" already exists. Use --force to overwrite.`);
      }
    }
    code = args.slug;
  } else {
    code = args.dryRun ? generateCode() : await uniqueCode(backend);
  }

  if (args.dryRun) {
    return buildPublicUrl(cfg, code);
  }

  let overwritten = false;
  if (args.force) {
    const existing = await backend.list(`${code}/`);
    if (existing.length) {
      const nestedMeta = await backend.list(nestedMetaPrefix(code));
      await backend.delete([...existing, ...nestedMeta]);
      overwritten = true;
    }
  }

  await mapLimit(uploads, UPLOAD_CONCURRENCY, async (u) => {
    await backend.put(`${code}/${u.key}`, await readFile(u.absPath), u.contentType);
  });

  const title = args.title ?? (await deriveTitle(uploads));
  const meta = buildMeta({
    code,
    slug: args.slug ?? null,
    title,
    uploads,
    sourcePath: args.path,
  });
  await backend.put(
    metaKey(code),
    Buffer.from(JSON.stringify(meta, null, 2)),
    "application/json",
  );

  if (cfg.mode === "cloudfront" && cfg.distributionId && overwritten) {
    const cf = makeCloudFront({ profile: args.profile });
    await invalidate(cf, cfg.distributionId, [`/${code}/*`]);
  }

  return buildPublicUrl(cfg, code);
}
```

(`deriveTitle` 함수와 `PublishArgs`·`UPLOAD_CONCURRENCY`는 그대로 둔다.)

- [ ] **Step 3: Refactor `src/commands/list.ts`**

상단 import(1–4행)와 본문을 교체:

```ts
import { resolveConfig, type Overrides } from "../lib/config.js";
import { makeBackend } from "../lib/backend.js";
import { buildPublicUrl } from "../lib/url.js";
import { isValidMeta, type Meta } from "../lib/meta.js";

export interface DocRow extends Meta {
  url: string;
}

export async function listDocs(
  flags: Overrides & { profile?: string },
): Promise<DocRow[]> {
  const cfg = resolveConfig(flags);
  const backend = makeBackend(cfg, { profile: flags.profile });
  const keys = await backend.list("_meta/");

  const settled = await Promise.all(
    keys.map(async (key): Promise<DocRow | null> => {
      try {
        const meta = await backend.getJson<unknown>(key);
        if (!isValidMeta(meta)) {
          console.warn(`Skipping ${key}: not a valid document sidecar.`);
          return null;
        }
        return { ...meta, url: buildPublicUrl(cfg, meta.code) };
      } catch (err) {
        console.warn(`Skipping ${key}: ${(err as Error).message}`);
        return null;
      }
    }),
  );

  const rows = settled.filter((r): r is DocRow => r !== null);
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return rows;
}
```

(`formatRows`는 그대로 둔다.)

- [ ] **Step 4: Refactor `src/commands/rm.ts`**

상단 import(1–2행)와 S3 호출부를 교체:

```ts
import { resolveConfig, type Overrides } from "../lib/config.js";
import { makeBackend } from "../lib/backend.js";
import { metaKey, nestedMetaPrefix } from "../lib/meta.js";
import { makeCloudFront, invalidate } from "../lib/cloudfront.js";
import { isValidPath, isValidCode } from "../lib/code.js";
import { confirm } from "../lib/prompt.js";
```

본문의 `const s3 = makeS3(...)` 이후를 교체:

```ts
  const cfg = resolveConfig(args);
  const backend = makeBackend(cfg, { profile: args.profile });

  const keys = await backend.list(`${args.id}/`);
  if (keys.length === 0) {
    throw new Error(`Document not found: ${args.id}`);
  }

  if (!args.yes) {
    const ok = await confirm(
      `Delete "${args.id}" (${keys.length} file(s))? [y/N] `,
    );
    if (!ok) throw new Error("Aborted.");
  }

  const nestedMeta = await backend.list(nestedMetaPrefix(args.id));
  await backend.delete([...keys, metaKey(args.id), ...nestedMeta]);
  if (cfg.mode === "cloudfront" && cfg.distributionId) {
    const cf = makeCloudFront({ profile: args.profile });
    await invalidate(cf, cfg.distributionId, [`/${args.id}/*`]);
  }
```

- [ ] **Step 5: Run the regression suite**

Run: `npx vitest run test/publish.test.ts test/list.test.ts test/rm.test.ts publish-open.test.ts`
Expected: PASS — 동작 무회귀 (S3Backend가 동일한 S3Client 커맨드를 발행하므로 mock이 그대로 잡음).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/commands/publish.ts src/commands/list.ts src/commands/rm.ts
git commit -m "refactor: route publish/list/rm through StorageBackend (no behavior change)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: LocalFsBackend

**Files:**
- Modify: `src/lib/backend.ts`
- Test: `test/backend.test.ts`

**Interfaces:**
- Produces: `class LocalFsBackend implements StorageBackend`(생성자 `(serveRoot: string)`). key는 posix `/`; OS 경로 변환은 내부에서 처리. `put`은 `contentType`을 무시(웹서버가 확장자로 추론). `delete`는 삭제 후 빈 부모 디렉토리를 정리.

- [ ] **Step 1: Write the failing test (append to `test/backend.test.ts`)**

```ts
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalFsBackend } from "../src/lib/backend.js";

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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/backend.test.ts`
Expected: FAIL — `LocalFsBackend` is not exported.

- [ ] **Step 3: Implement `LocalFsBackend` (append to `src/lib/backend.ts`)**

Add these imports at the top of `src/lib/backend.ts`:

```ts
import { mkdir, writeFile, readFile, rm, rmdir, readdir } from "node:fs/promises";
import { join, dirname, sep } from "node:path";
```

Add the class:

```ts
/** Writes into a local directory that an external web server serves. */
export class LocalFsBackend implements StorageBackend {
  constructor(private readonly serveRoot: string) {}

  /** posix key -> OS absolute path under serveRoot. */
  private full(key: string): string {
    return join(this.serveRoot, ...key.split("/"));
  }

  async put(key: string, body: Buffer, _contentType: string): Promise<void> {
    // contentType is intentionally ignored: the web server infers it from the
    // file extension. We only need the bytes on disk at the right path.
    const p = this.full(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }

  async list(prefix: string): Promise<string[]> {
    const all = await this.walk(this.serveRoot, "");
    return all.filter((k) => k.startsWith(prefix)).sort();
  }

  async exists(prefix: string): Promise<boolean> {
    return (await this.list(prefix)).length > 0;
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) {
      await rm(this.full(key), { force: true });
      await this.pruneParents(key);
    }
  }

  async getJson<T = unknown>(key: string): Promise<T> {
    return JSON.parse(await readFile(this.full(key), "utf8")) as T;
  }

  private async walk(dir: string, rel: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return []; // serveRoot may not exist yet
    }
    const out: string[] = [];
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...(await this.walk(join(dir, e.name), childRel)));
      else out.push(childRel);
    }
    return out;
  }

  /** Remove now-empty parent dirs of a deleted key, up to (not incl.) serveRoot. */
  private async pruneParents(key: string): Promise<void> {
    let dir = dirname(this.full(key));
    while (dir.startsWith(this.serveRoot + sep)) {
      try {
        if ((await readdir(dir)).length > 0) break;
        await rmdir(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/backend.test.ts` → Expected: PASS (11 tests total).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/backend.ts test/backend.test.ts
git commit -m "feat: add LocalFsBackend (serveRoot filesystem storage backend)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 4: Config — self-hosted 모드 파생 + 필드 + 모호성 가드 + makeBackend 분기 + describeConfig

**Files:**
- Modify: `src/lib/config.ts`
- Modify: `src/lib/backend.ts` (makeBackend self-hosted 분기)
- Modify: `src/commands/config.ts` (describeConfig self-hosted 표시)
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  - `type Mode = "s3-website" | "cloudfront" | "self-hosted"`.
  - `Config`에 `bucket?`/`region?`(optional로 완화) + `serveRoot?: string; host?: string; port?: number; scheme?: "http"|"https"` 추가.
  - `Overrides`에 `serveRoot?: string; host?: string; port?: number; scheme?: "http"|"https"` 추가.
  - `makeBackend`가 `self-hosted`에서 `LocalFsBackend(cfg.serveRoot)` 반환.

- [ ] **Step 1: Write failing tests (append to `test/config.test.ts` `describe("resolveConfig")`)**

먼저 파일 상단 `ENV_KEYS` 배열에 self-hosted env를 추가:

```ts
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
];
```

그리고 테스트 추가:

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/config.test.ts`
Expected: FAIL — self-hosted mode not derived / no ambiguity guard.

- [ ] **Step 3: Update `src/lib/config.ts`**

`Mode`·`Config`·`Overrides` 타입 (6–23행)을 교체:

```ts
export type Mode = "s3-website" | "cloudfront" | "self-hosted";

export interface Config {
  mode: Mode;
  // cloud modes (s3-website / cloudfront)
  bucket?: string;
  region?: string;
  websiteEndpoint?: string; // s3-website
  distributionId?: string; // cloudfront
  domain?: string; // cloudfront
  // self-hosted
  serveRoot?: string;
  host?: string; // DDNS/domain/static IP; if unset, public IP is auto-detected
  port?: number;
  scheme?: "http" | "https";
}

/** Per-field overrides accepted from CLI flags. */
export interface Overrides {
  bucket?: string;
  region?: string;
  domain?: string;
  distribution?: string;
  serveRoot?: string;
  host?: string;
  port?: number;
  scheme?: "http" | "https";
}
```

`resolveConfig` 안에서 4개 변수 계산 직후(현행 71–74행, `distributionId` 계산 다음)에 self-hosted 파생 블록을 삽입 — **cloudfront 부분설정 가드보다 먼저**:

```ts
  const serveRoot =
    flags.serveRoot ?? process.env.HOSTDOC_SERVE_ROOT ?? file?.serveRoot;
  const host = flags.host ?? process.env.HOSTDOC_HOST ?? file?.host;
  const port =
    flags.port ??
    (process.env.HOSTDOC_PORT ? Number(process.env.HOSTDOC_PORT) : undefined) ??
    file?.port;
  const scheme =
    flags.scheme ??
    (process.env.HOSTDOC_SCHEME as "http" | "https" | undefined) ??
    file?.scheme;

  // serveRoot is the self-hosted discriminator. Mixing it with AWS fields is a
  // mistake we surface rather than silently pick a mode.
  if (serveRoot) {
    if (bucket || domain || distributionId) {
      throw new Error(
        "Ambiguous config: serveRoot (self-hosted) is set alongside bucket/domain/distribution (AWS). Pick one hosting mode.",
      );
    }
    return { mode: "self-hosted", serveRoot, host, port, scheme };
  }
```

(이후 기존 cloudfront 부분설정 가드·cloudfront·s3-website 분기는 그대로 둔다.)

- [ ] **Step 4: Update `makeBackend` in `src/lib/backend.ts`**

`makeBackend`를 self-hosted 분기 + 가드로 교체:

```ts
export function makeBackend(cfg: Config, opts: { profile?: string }): StorageBackend {
  if (cfg.mode === "self-hosted") {
    if (!cfg.serveRoot) throw new Error("self-hosted config is missing serveRoot.");
    return new LocalFsBackend(cfg.serveRoot);
  }
  if (!cfg.bucket) throw new Error("cloud config is missing bucket.");
  return new S3Backend(makeS3({ region: cfg.region, profile: opts.profile }), cfg.bucket);
}
```

- [ ] **Step 5: Update `describeConfig` in `src/commands/config.ts`**

전체 교체:

```ts
import { resolveConfig, type Overrides } from "../lib/config.js";

export function describeConfig(flags: Overrides): string {
  const cfg = resolveConfig(flags);
  if (cfg.mode === "self-hosted") {
    return [
      `mode: ${cfg.mode}`,
      `serveRoot: ${cfg.serveRoot}`,
      `host: ${cfg.host ?? "(auto-detect public IP)"}`,
      `port: ${cfg.port ?? "(default)"}`,
      `scheme: ${cfg.scheme ?? "http"}`,
    ].join("\n");
  }
  const lines = [
    `mode: ${cfg.mode}`,
    `bucket: ${cfg.bucket}`,
    `region: ${cfg.region}`,
  ];
  if (cfg.mode === "s3-website") lines.push(`websiteEndpoint: ${cfg.websiteEndpoint}`);
  else lines.push(`domain: ${cfg.domain}`, `distributionId: ${cfg.distributionId}`);
  return lines.join("\n");
}
```

- [ ] **Step 6: Run tests + typecheck**

Run: `npx vitest run test/config.test.ts test/backend.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: no errors (bucket/region 완화가 커맨드를 깨지 않음 — Task 2에서 직접 참조 제거 완료).
Run: `npx vitest run` → Expected: 전체 스위트 PASS (무회귀).

- [ ] **Step 7: Commit**

```bash
git add src/lib/config.ts src/lib/backend.ts src/commands/config.ts test/config.test.ts
git commit -m "feat: derive self-hosted mode from serveRoot + config fields/guard

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 5: 호스트 해석 — detectPublicIp + ensureHost

**Files:**
- Create: `src/lib/host.ts`
- Test: `test/host.test.ts`

**Interfaces:**
- Consumes: `Config`(Task 4), global `fetch`.
- Produces:
  - `function detectPublicIp(): Promise<string>` — echo 서비스에서 공인 IP 텍스트를 trim해 반환. 모두 실패 시 throw.
  - `function ensureHost(cfg: Config): Promise<Config>` — self-hosted + host 미설정이면 IP 감지 + 경고 후 `{...cfg, host, scheme: cfg.scheme ?? "http"}` 반환. 그 외(호스트 있음/클라우드)는 cfg 그대로.

- [ ] **Step 1: Write the failing test**

Create `test/host.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/host.test.ts`
Expected: FAIL — `Cannot find module '../src/lib/host.js'`.

- [ ] **Step 3: Implement `src/lib/host.ts`**

```ts
import type { Config } from "./config.js";

// External echo services that return the caller's public IP as plain text.
const ECHO_SERVICES = ["https://api.ipify.org", "https://icanhazip.com"];

/** Detect this machine's public IP via an external echo service. */
export async function detectPublicIp(): Promise<string> {
  for (const url of ECHO_SERVICES) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const ip = (await res.text()).trim();
      if (ip) return ip;
    } catch {
      // try the next service
    }
  }
  throw new Error(
    "Could not detect a public IP from the echo services. Set --host / HOSTDOC_HOST (DDNS, domain, or static IP) explicitly.",
  );
}

/**
 * Resolve the effective host for self-hosted mode exactly once, before building
 * URLs. If a host is configured it is used as-is; otherwise the public IP is
 * detected and the user is warned that the link may break if the IP changes.
 * No-op for cloud modes.
 */
export async function ensureHost(cfg: Config): Promise<Config> {
  if (cfg.mode !== "self-hosted" || cfg.host) return cfg;
  const ip = await detectPublicIp();
  console.warn(
    `Warning: no host configured; using detected public IP ${ip}. ` +
      "If your IP changes (dynamic ISP), published links will break. " +
      "Set --host (DDNS/domain/static IP) for stable links.",
  );
  return { ...cfg, host: ip, scheme: cfg.scheme ?? "http" };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/host.test.ts` → Expected: PASS (5 tests).
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/host.ts test/host.test.ts
git commit -m "feat: add public-IP detection + ensureHost for self-hosted links

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 6: buildPublicUrl self-hosted 분기 + ensureHost 배선 + self-hosted E2E

**Files:**
- Modify: `src/lib/url.ts`
- Modify: `src/commands/publish.ts` (ensureHost)
- Modify: `src/commands/list.ts` (ensureHost)
- Modify: `src/commands/open.ts` (ensureHost, async)
- Modify: `src/index.ts` (open 커맨드 action await, publish --open await)
- Modify: `test/url.test.ts`, `test/open.test.ts`, `test/publish-open.test.ts` (open 경로 async 반영)
- Test: `test/self-hosted.test.ts` (신규 E2E)

**Interfaces:**
- Consumes: `ensureHost`(Task 5).
- Produces: `buildPublicUrl` self-hosted 분기(host 필수, 미해석 시 throw). `resolveOpenUrl`/`runOpen`/`openPublishedUrl`가 `Promise<string>`.

- [ ] **Step 1: Write failing unit tests for `buildPublicUrl` (append to `test/url.test.ts` `describe("buildPublicUrl")`)**

```ts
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
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/url.test.ts`
Expected: FAIL — self-hosted branch not implemented (falls through, wrong output).

- [ ] **Step 3: Implement the self-hosted branch in `src/lib/url.ts`**

`buildPublicUrl` (23–28행)을 교체:

```ts
export function buildPublicUrl(cfg: Config, code: string): string {
  if (cfg.mode === "cloudfront") {
    return `https://${cfg.domain}/${code}/`;
  }
  if (cfg.mode === "self-hosted") {
    if (!cfg.host) {
      throw new Error(
        "self-hosted URL requires a resolved host; call ensureHost() before buildPublicUrl().",
      );
    }
    const scheme = cfg.scheme ?? "http";
    const defaultPort = scheme === "https" ? 443 : 80;
    const portPart = cfg.port && cfg.port !== defaultPort ? `:${cfg.port}` : "";
    return `${scheme}://${cfg.host}${portPart}/${code}/`;
  }
  return `${cfg.websiteEndpoint}/${code}/`;
}
```

Run: `npx vitest run test/url.test.ts` → Expected: PASS.

- [ ] **Step 4: Wire `ensureHost` into publish**

`src/commands/publish.ts`에 import 추가:

```ts
import { ensureHost } from "../lib/host.js";
```

`runPublish`에서 `resolveConfig(...)`로 얻은 `cfg`를 self-hosted 호스트 확정 버전으로 바꾼다. `const backend = makeBackend(cfg, ...)` **다음 줄**에 삽입하고, 이후 모든 `buildPublicUrl(cfg, ...)`가 이 확정된 cfg를 쓰도록 변수를 재사용:

```ts
  const cfg = await ensureHost(resolveConfig({
    bucket: args.bucket,
    region: args.region,
    domain: args.domain,
    distribution: args.distribution,
    serveRoot: args.serveRoot,
    host: args.host,
    port: args.port,
    scheme: args.scheme,
  }));
  const backend = makeBackend(cfg, { profile: args.profile });
```

그리고 `PublishArgs`에 self-hosted 필드를 추가(14–25행 인터페이스에):

```ts
  serveRoot?: string;
  host?: string;
  port?: number;
  scheme?: "http" | "https";
```

(dryRun의 `buildPublicUrl(cfg, code)`도 이제 host가 확정된 cfg를 쓰므로 self-hosted dry-run이 올바른 링크를 반환한다.)

- [ ] **Step 5: Wire `ensureHost` into list**

`src/commands/list.ts`에 import 추가하고 `resolveConfig`를 감싼다:

```ts
import { ensureHost } from "../lib/host.js";
```
```ts
  const cfg = await ensureHost(resolveConfig(flags));
  const backend = makeBackend(cfg, { profile: flags.profile });
```

- [ ] **Step 6: Make open async + wire ensureHost**

`src/commands/open.ts` 전체 교체:

```ts
import { resolveConfig, type Overrides } from "../lib/config.js";
import { ensureHost } from "../lib/host.js";
import { buildPublicUrl } from "../lib/url.js";
import { openInBrowser } from "../lib/browser.js";
import { isValidPath, isValidCode } from "../lib/code.js";

export async function resolveOpenUrl(
  args: { id: string } & Overrides,
): Promise<string> {
  if (!isValidPath(args.id) && !isValidCode(args.id)) {
    throw new Error(`Invalid id: ${args.id}`);
  }
  const cfg = await ensureHost(resolveConfig(args));
  return buildPublicUrl(cfg, args.id);
}

export async function runOpen(args: { id: string } & Overrides): Promise<string> {
  const url = await resolveOpenUrl(args);
  openInBrowser(url);
  return url;
}

/** Open a just-published URL: derive its (possibly nested) path and re-open under `overrides`. */
export async function openPublishedUrl(
  url: string,
  overrides: Overrides = {},
): Promise<string> {
  const id = new URL(url).pathname.replace(/^\/+|\/+$/g, "");
  return runOpen({ id, ...overrides });
}
```

- [ ] **Step 7: Update `src/index.ts` open wiring**

`open` 커맨드 action을 async + await로:

```ts
withCommon(program.command("open <id>"))
  .description("Open a document's URL in your browser (does not verify the document exists)")
  .action(async (id, opts) => {
    try {
      console.log(await runOpen({ id, ...overrides(opts) }));
    } catch (err) {
      fail(err);
    }
  });
```

`publish --open` 라인(165행)을 await로:

```ts
      if (opts.open && !opts.dryRun) await openPublishedUrl(url, overrides(opts));
```

- [ ] **Step 8: Update the open tests to await the now-async API**

`test/open.test.ts`의 `runOpen`/`resolveOpenUrl` 호출을 `await`로 감싸고 해당 `it`을 `async`로 (모든 호출부). `test/publish-open.test.ts`의 3개 `openPublishedUrl(...)` 호출을 `await openPublishedUrl(...)`로 바꾸고 각 `it`을 `async (...) =>`로 변경. 예:

```ts
  it("forwards overrides so the opened URL matches the override config", async () => {
    const url = await openPublishedUrl(
      "http://envbkt.s3-website-us-east-1.amazonaws.com/abc/",
      { bucket: "flagbkt", region: "us-east-1" },
    );
    expect(url).toBe("http://flagbkt.s3-website-us-east-1.amazonaws.com/abc/");
    expect(openInBrowser).toHaveBeenCalledWith(
      "http://flagbkt.s3-website-us-east-1.amazonaws.com/abc/",
    );
  });
```

(다른 두 `it`도 동일하게 `async` + `await` 적용.)

- [ ] **Step 9: Write the self-hosted E2E test**

Create `test/self-hosted.test.ts`:

```ts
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
```

- [ ] **Step 10: Run all tests + typecheck**

Run: `npx vitest run test/self-hosted.test.ts test/url.test.ts test/open.test.ts test/publish-open.test.ts` → Expected: PASS.
Run: `npx vitest run` → Expected: 전체 스위트 PASS.
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 11: Commit**

```bash
git add src/lib/url.ts src/commands/publish.ts src/commands/list.ts src/commands/open.ts src/index.ts test/url.test.ts test/open.test.ts test/publish-open.test.ts test/self-hosted.test.ts
git commit -m "feat: self-hosted URL building + ensureHost wiring across commands

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 7: 수동 웹서버 설정 스니펫 (Caddy + nginx)

**Files:**
- Create: `src/lib/snippet.ts`
- Test: `test/snippet.test.ts`

**Interfaces:**
- Produces:
  - `interface SnippetOpts { serveRoot: string; host?: string; port?: number }`
  - `function caddySnippet(opts: SnippetOpts): string`
  - `function nginxSnippet(opts: SnippetOpts): string`
  - 두 스니펫 모두: `/_*` 403 차단 + 트레일링슬래시/확장자없는 URI에 `index.html` + 디렉토리 리스팅 off.

- [ ] **Step 1: Write the failing test**

Create `test/snippet.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { caddySnippet, nginxSnippet } from "../src/lib/snippet.js";

describe("caddySnippet", () => {
  const s = caddySnippet({ serveRoot: "/srv/www", host: "docs.example.com" });
  it("roots at the serve dir", () => expect(s).toContain("root * /srv/www"));
  it("blocks /_* with 403", () => {
    expect(s).toMatch(/path \/_\*/);
    expect(s).toContain("respond @hidden 403");
  });
  it("rewrites to index.html", () => expect(s).toContain("try_files {path} {path}/index.html"));
  it("serves via file_server (listing off by default)", () => expect(s).toContain("file_server"));
});

describe("nginxSnippet", () => {
  const s = nginxSnippet({ serveRoot: "/srv/www", host: "docs.example.com", port: 8080 });
  it("roots at the serve dir and listens on the port", () => {
    expect(s).toContain("root /srv/www;");
    expect(s).toContain("listen 8080;");
  });
  it("blocks /_* with 403", () => expect(s).toContain("location ~ ^/_ { return 403; }"));
  it("rewrites to index.html", () => expect(s).toContain("try_files $uri $uri/index.html =404;"));
  it("disables directory listing", () => expect(s).toContain("autoindex off;"));
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/snippet.test.ts`
Expected: FAIL — `Cannot find module '../src/lib/snippet.js'`.

- [ ] **Step 3: Implement `src/lib/snippet.ts`**

```ts
export interface SnippetOpts {
  serveRoot: string;
  host?: string;
  port?: number;
}

/** Caddyfile snippet: root, /_* block, index rewrite, static file server. */
export function caddySnippet(opts: SnippetOpts): string {
  const site = opts.host
    ? opts.port
      ? `${opts.host}:${opts.port}`
      : opts.host
    : opts.port
      ? `:${opts.port}`
      : ":80";
  return [
    `${site} {`,
    `\troot * ${opts.serveRoot}`,
    `\t# Block hostdoc's private sidecars (/_meta and any /_*).`,
    `\t@hidden path /_*`,
    `\trespond @hidden 403`,
    `\t# Serve index.html for directory / extensionless URIs.`,
    `\ttry_files {path} {path}/index.html`,
    `\tfile_server`,
    `}`,
  ].join("\n");
}

/** nginx server block: root, /_* block, index rewrite, listing off. */
export function nginxSnippet(opts: SnippetOpts): string {
  const listen = opts.port ?? 80;
  const serverName = opts.host ?? "_";
  return [
    `server {`,
    `\tlisten ${listen};`,
    `\tserver_name ${serverName};`,
    `\troot ${opts.serveRoot};`,
    `\tautoindex off;`,
    `\tindex index.html;`,
    `\t# Block hostdoc's private sidecars (/_meta and any /_*).`,
    `\tlocation ~ ^/_ { return 403; }`,
    `\t# Serve index.html for directory / extensionless URIs.`,
    `\tlocation / { try_files $uri $uri/index.html =404; }`,
    `}`,
  ].join("\n");
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/snippet.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/snippet.ts test/snippet.test.ts
git commit -m "feat: Caddy/nginx config snippets (_meta block + index rewrite)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 8: self-hosted setup 커맨드 + CLI 배선

**Files:**
- Create: `src/commands/setup-selfhosted.ts`
- Create: `src/lib/which.ts`
- Modify: `src/index.ts` (setup 옵션 분기, withCommon/overrides self-hosted 필드)
- Test: `test/setup-selfhosted.test.ts`

**Interfaces:**
- Consumes: `saveConfig`/`Config`(Task 4), `caddySnippet`/`nginxSnippet`(Task 7).
- Produces:
  - `type Server = "caddy" | "nginx"`
  - `function chooseServer(opts: { nginx?: boolean; caddy?: boolean; nginxDetected: boolean }): Server`
  - `function runSetupSelfHosted(args): { cfg: Config; server: Server; snippet: string; warning: string }`
  - `function onPath(bin: string): boolean` (`src/lib/which.ts`)

- [ ] **Step 1: Write the failing test**

Create `test/setup-selfhosted.test.ts`:

```ts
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
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/setup-selfhosted.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `src/lib/which.ts`**

```ts
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** True if `bin` (or `bin.exe`) is found on PATH. */
export function onPath(bin: string): boolean {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return dirs.some((d) => existsSync(join(d, bin)) || existsSync(join(d, `${bin}.exe`)));
}
```

- [ ] **Step 4: Implement `src/commands/setup-selfhosted.ts`**

```ts
import { mkdirSync } from "node:fs";
import { saveConfig, type Config } from "../lib/config.js";
import { caddySnippet, nginxSnippet } from "../lib/snippet.js";

export type Server = "caddy" | "nginx";

/** Default Caddy; nginx only when explicitly requested or detected. --caddy wins. */
export function chooseServer(opts: {
  nginx?: boolean;
  caddy?: boolean;
  nginxDetected: boolean;
}): Server {
  if (opts.caddy) return "caddy";
  if (opts.nginx) return "nginx";
  return opts.nginxDetected ? "nginx" : "caddy";
}

export interface SelfHostedSetupArgs {
  serveRoot: string;
  host?: string;
  port?: number;
  scheme?: "http" | "https";
  nginx?: boolean;
  caddy?: boolean;
  nginxDetected: boolean;
}

export function runSetupSelfHosted(args: SelfHostedSetupArgs): {
  cfg: Config;
  server: Server;
  snippet: string;
  warning: string;
} {
  mkdirSync(args.serveRoot, { recursive: true });
  const cfg: Config = {
    mode: "self-hosted",
    serveRoot: args.serveRoot,
    host: args.host,
    port: args.port,
    scheme: args.scheme,
  };
  saveConfig(cfg);

  const server = chooseServer(args);
  const snippetOpts = { serveRoot: args.serveRoot, host: args.host, port: args.port };
  const snippet = server === "nginx" ? nginxSnippet(snippetOpts) : caddySnippet(snippetOpts);

  const warning = [
    "Security: hostdoc only writes into the serve directory; listing is off and /_* is blocked.",
    "Network exposure (port-forwarding, firewall, router) is your responsibility — expose only what you intend.",
  ].join("\n");

  return { cfg, server, snippet, warning };
}
```

- [ ] **Step 5: Wire the CLI in `src/index.ts`**

`withCommon`에 self-hosted 오버라이드 옵션 추가:

```ts
function withCommon(cmd: Command): Command {
  return cmd
    .option("--profile <name>", "AWS profile")
    .option("--region <region>", "AWS region")
    .option("--bucket <name>", "override bucket")
    .option("--domain <domain>", "override domain (cloudfront mode)")
    .option("--distribution <id>", "override distribution id (cloudfront mode)")
    .option("--serve-root <path>", "local serve directory (self-hosted mode)")
    .option("--host <host>", "public host: DDNS/domain/static IP (self-hosted mode)")
    .option("--port <port>", "non-standard port (self-hosted mode)")
    .option("--scheme <scheme>", "http|https (self-hosted mode)");
}
```

`overrides`에 매핑 추가:

```ts
function overrides(o: OptionValues) {
  return {
    profile: o.profile as string | undefined,
    region: o.region as string | undefined,
    bucket: o.bucket as string | undefined,
    domain: o.domain as string | undefined,
    distribution: o.distribution as string | undefined,
    serveRoot: o.serveRoot as string | undefined,
    host: o.host as string | undefined,
    port: o.port ? Number(o.port) : undefined,
    scheme: o.scheme as "http" | "https" | undefined,
  };
}
```

파일 상단 import에 추가:

```ts
import { runSetupSelfHosted } from "./commands/setup-selfhosted.js";
import { onPath } from "./lib/which.js";
```

`setup` 커맨드 정의 전체(53–72행)를 교체 — `--bucket`/`--region`을 `requiredOption`에서 일반 `option`으로 낮추고 `--serve-root` 분기 추가:

```ts
program
  .command("setup")
  .description("Create hosting infra and save config: s3-website (--bucket/--region) or self-hosted (--serve-root)")
  .option("--bucket <name>", "bucket name to create (s3-website)")
  .option("--region <region>", "AWS region for the bucket (s3-website)")
  .option("--profile <name>", "AWS profile")
  .option("--serve-root <path>", "local serve directory (self-hosted)")
  .option("--host <host>", "public host: DDNS/domain/static IP (self-hosted)")
  .option("--port <port>", "non-standard port (self-hosted)")
  .option("--scheme <scheme>", "http|https (self-hosted)")
  .option("--nginx", "emit an nginx config snippet (self-hosted)")
  .option("--caddy", "emit a Caddy config snippet even if nginx is detected (self-hosted)")
  .action(async (opts) => {
    try {
      if (opts.serveRoot) {
        const { cfg, server, snippet, warning } = runSetupSelfHosted({
          serveRoot: opts.serveRoot,
          host: opts.host,
          port: opts.port ? Number(opts.port) : undefined,
          scheme: opts.scheme,
          nginx: opts.nginx,
          caddy: opts.caddy,
          nginxDetected: onPath("nginx"),
        });
        console.log(`Configured self-hosted mode; serve root: ${cfg.serveRoot}`);
        console.log(`\nAdd this ${server} config, then reload your web server:\n`);
        console.log(snippet);
        console.log(`\n${warning}`);
        return;
      }
      if (!opts.bucket || !opts.region) {
        throw new Error(
          "setup requires --bucket and --region (s3-website), or --serve-root (self-hosted).",
        );
      }
      const cfg = await runSetup({
        bucket: opts.bucket,
        region: opts.region,
        profile: opts.profile,
      });
      console.log(`Created s3-website bucket "${cfg.bucket}".`);
      console.log(`Public base: ${cfg.websiteEndpoint}/`);
      console.log("Note: this bucket serves content publicly over HTTP.");
    } catch (err) {
      fail(err);
    }
  });
```

- [ ] **Step 6: Run tests + full suite + typecheck**

Run: `npx vitest run test/setup-selfhosted.test.ts` → Expected: PASS.
Run: `npx vitest run` → Expected: 전체 스위트 PASS.
Run: `npm run typecheck` → Expected: no errors.
Run: `npm run build` → Expected: `dist/` emit 성공.

- [ ] **Step 7: Manual smoke (self-hosted publish, no AWS)**

```bash
node --import tsx src/index.ts setup --serve-root /tmp/hd-www --host docs.example.com
mkdir -p /tmp/hd-src && echo '<title>Hi</title>' > /tmp/hd-src/index.html
node --import tsx src/index.ts publish /tmp/hd-src --slug demo --serve-root /tmp/hd-www --host docs.example.com
```
Expected: `http://docs.example.com/demo/` 출력, `/tmp/hd-www/demo/index.html`·`/tmp/hd-www/_meta/demo.json` 생성.

- [ ] **Step 8: Commit**

```bash
git add src/commands/setup-selfhosted.ts src/lib/which.ts src/index.ts test/setup-selfhosted.test.ts
git commit -m "feat: hostdoc setup --serve-root (self-hosted config + web-server snippet)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Self-Review

**Spec coverage:**
- 스토리지 백엔드 추상화 → Task 1(인터페이스+S3Backend), Task 3(LocalFsBackend), Task 2(커맨드 리팩터). ✓
- 모드 파생 & config(serveRoot/host/port/scheme, 가드) → Task 4. ✓
- 호스트/URL 해석(설정 우선 + IP 자동감지 + 경고, sync buildPublicUrl) → Task 5(host.ts), Task 6(buildPublicUrl+배선). ✓
- `_meta` 보호 + index + 스니펫(Caddy 기본/nginx 옵션) → Task 7(snippet), Task 8(server 선택). ✓
- CDN 없음 → invalidation skip: publish/rm의 `cfg.mode === "cloudfront"` 가드가 그대로라 self-hosted 미진입. Task 2에서 보존. ✓
- setup(self-hosted, 설치 없음) → Task 8. ✓
- 무회귀(기존 두 모드 + CI) → Task 2 Step 5, Task 4 Step 6, Task 6 Step 10 전체 스위트. ✓
- Acceptance criteria 6개 → 각각 Task 6 E2E(publish/list/rm host URL, IP 경고=Task 5), Task 7/8(스니펫 _meta/index), Task 8(setup). ✓

**Placeholder scan:** TBD/TODO/"handle edge cases" 없음. 모든 코드 스텝에 실제 코드 포함. ✓

**Type consistency:** `StorageBackend`(put/list/exists/delete/getJson), `makeBackend(cfg, {profile})`, `ensureHost(cfg): Promise<Config>`, `buildPublicUrl(cfg, code)`, `chooseServer`/`runSetupSelfHosted`, `Overrides`의 serveRoot/host/port/scheme — Task 간 시그니처 일치 확인. `PublishArgs`에 self-hosted 필드 추가(Task 6 Step 4)로 `resolveConfig` 인자와 정합. ✓

**주의 사항(구현자용):**
- Task 4에서 `bucket`/`region`을 optional로 완화하기 **전에** Task 2 리팩터가 완료되어야 타입체크가 깨지지 않는다(순서 엄수).
- Task 6에서 open 경로가 async로 바뀌므로 `test/open.test.ts`·`test/publish-open.test.ts`를 반드시 함께 수정(안 하면 sync 반환 기대가 Promise를 받아 실패).
