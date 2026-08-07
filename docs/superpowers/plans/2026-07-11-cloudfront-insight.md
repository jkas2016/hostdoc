# CloudFront Insight (Visit Stats) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `hostdoc insight <code>` that reports per-document hits + approximate unique visitors for cloudfront-mode sites, from CloudFront standard-logging (v2) access logs the user provisions in their own AWS.

**Architecture:** Terraform provisions a dedicated private log bucket (30-day expiry) and a CloudWatch vended-logs delivery pipeline (source→destination→delivery) that writes gzipped W3C access logs to it. The CLI lists those log objects, gunzips them, parses the tab-separated W3C records with a pure parser, filters to the document's `/<code>/` prefix, and aggregates hits + unique client IPs (bots/errors filtered). Parsing and aggregation are pure functions; only the command touches AWS.

**Tech Stack:** TypeScript (ESM, `.js` import suffix in source), Node `node:zlib` gunzip, `@aws-sdk/client-s3`, Terraform (`hashicorp/aws >= 5.0`), vitest + `aws-sdk-client-mock`.

## Global Constraints

- ESM: relative imports in `.ts` source MUST use a `.js` extension (e.g. `./insight.js`).
- CI runs build→typecheck→test with **no AWS creds, no network, no Terraform** — every test must pass offline. Terraform is validated locally only.
- Build stays on `tsc` (`npm run build`); typecheck is `npm run typecheck` (tsgo, no emit).
- Tests use `aws-sdk-client-mock`; `test/setup-env.ts` repoints `XDG_CONFIG_HOME`; state is set via `HOSTDOC_*` env vars.
- Mode is **derived** in `resolveConfig` and never stored; do not add mode-derivation logic. `insight` is cloudfront-only for this slice.
- CloudFront standard logging **v2** (delivery pipeline), not v1 legacy. Log bucket is ACL-free (bucket-policy delivery). Delivery resources must be created in `us-east-1` (use the existing `aws.us_east_1` provider alias).
- Privacy: log only the minimal field set; client IP is used for unique-visitor approximation only; document the IP-retention notice.

---

## File Structure

- **Create** `src/lib/cflog.ts` — pure CloudFront W3C log parser (text → records). No I/O.
- **Create** `src/lib/insight.ts` — pure aggregation + log-key date selection. No I/O.
- **Create** `src/commands/insight.ts` — `runInsight` orchestration: resolve config, list/get/gunzip log objects, parse, aggregate, format.
- **Modify** `src/lib/aws.ts` — add `getObjectBytes` (raw bytes for gunzip).
- **Modify** `src/lib/config.ts` — add `logBucket?: string` to `Config`.
- **Modify** `src/commands/init.ts` — read optional `log_bucket_name` Terraform output into `cfg.logBucket`.
- **Modify** `src/index.ts` — register the `insight <code>` command.
- **Modify** `infra/main.tf`, `infra/outputs.tf`, `infra/variables.tf` — log bucket + delivery pipeline + output + retention variable.
- **Modify** `README.md` — usage + privacy notice.
- **Create** tests: `test/cflog.test.ts`, `test/insight.test.ts`, `test/insight-command.test.ts`; **modify** `test/aws` coverage via command test; **modify** `test/init.test.ts`.

---

## Task 1: CloudFront W3C log parser (`src/lib/cflog.ts`)

**Files:**
- Create: `src/lib/cflog.ts`
- Test: `test/cflog.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `interface LogRecord { date: string; time: string; cIp: string; uriStem: string; status: string; userAgent: string; edgeResult: string; }`
  - `function parseCloudFrontLog(text: string): LogRecord[]`

Field mapping is **dynamic**: read the `#Fields:` header line and map by CloudFront field name (`date`, `time`, `c-ip`, `cs-uri-stem`, `sc-status`, `cs(User-Agent)`, `x-edge-result-type`). Never assume fixed column positions. Values are URL-decoded (CloudFront percent-encodes spaces/specials); a malformed escape falls back to the raw value. Lines starting with `#` and blank lines are skipped. No `#Fields` header → `[]`.

- [ ] **Step 1: Write the failing test**

```ts
// test/cflog.test.ts
import { describe, it, expect } from "vitest";
import { parseCloudFrontLog } from "../src/lib/cflog.js";

const HEADER =
  "#Version: 1.0\n" +
  "#Fields: date time c-ip cs-uri-stem sc-status cs(User-Agent) x-edge-result-type\n";

describe("parseCloudFrontLog", () => {
  it("maps fields by the #Fields header, not fixed positions", () => {
    const log =
      HEADER +
      "2026-07-11\t21:34:06\t203.0.113.5\t/abc/index.html\t200\tMozilla%2F5.0\tHit\n";
    const recs = parseCloudFrontLog(log);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toEqual({
      date: "2026-07-11",
      time: "21:34:06",
      cIp: "203.0.113.5",
      uriStem: "/abc/index.html",
      status: "200",
      userAgent: "Mozilla/5.0", // %2F decoded
      edgeResult: "Hit",
    });
  });

  it("skips comment and blank lines and returns [] without a #Fields header", () => {
    expect(parseCloudFrontLog("#Version: 1.0\n\n")).toEqual([]);
    expect(parseCloudFrontLog("")).toEqual([]);
  });

  it("tolerates a malformed percent-escape by keeping the raw value", () => {
    const log = HEADER + "2026-07-11\t00:00:00\t1.1.1.1\t/x/%\t200\tUA\tMiss\n";
    expect(parseCloudFrontLog(log)[0].uriStem).toBe("/x/%");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/cflog.test.ts`
Expected: FAIL — `parseCloudFrontLog` not found / module missing.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/lib/cflog.ts
export interface LogRecord {
  date: string;
  time: string;
  cIp: string;
  uriStem: string;
  status: string;
  userAgent: string;
  edgeResult: string;
}

// CloudFront field name -> LogRecord key.
const FIELD_MAP: Record<string, keyof LogRecord> = {
  date: "date",
  time: "time",
  "c-ip": "cIp",
  "cs-uri-stem": "uriStem",
  "sc-status": "status",
  "cs(User-Agent)": "userAgent",
  "x-edge-result-type": "edgeResult",
};

function safeDecode(v: string): string {
  if (v === "-" || v === "") return v === "-" ? "" : v;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** Parse a decompressed CloudFront standard-log (W3C, tab-separated) file. */
export function parseCloudFrontLog(text: string): LogRecord[] {
  const lines = text.split("\n");
  let cols: (keyof LogRecord | null)[] | null = null;
  const out: LogRecord[] = [];

  for (const line of lines) {
    if (line.startsWith("#Fields:")) {
      const names = line.slice("#Fields:".length).trim().split(/\s+/);
      cols = names.map((n) => FIELD_MAP[n] ?? null);
      continue;
    }
    if (line.startsWith("#") || line.trim() === "" || !cols) continue;

    const parts = line.split("\t");
    const rec: LogRecord = {
      date: "",
      time: "",
      cIp: "",
      uriStem: "",
      status: "",
      userAgent: "",
      edgeResult: "",
    };
    for (let i = 0; i < cols.length; i++) {
      const key = cols[i];
      if (key) rec[key] = safeDecode(parts[i] ?? "");
    }
    out.push(rec);
  }
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/cflog.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/cflog.ts test/cflog.test.ts
git commit -m "feat: pure CloudFront W3C access-log parser (#43)"
```

---

## Task 2: Insight aggregation + log-key selection (`src/lib/insight.ts`)

**Files:**
- Create: `src/lib/insight.ts`
- Test: `test/insight.test.ts`

**Interfaces:**
- Consumes: `LogRecord` from `./cflog.js`.
- Produces:
  - `interface InsightResult { code: string; hits: number; uniqueVisitors: number; since: string | null; until: string | null; }`
  - `function aggregateInsight(records: LogRecord[], code: string): InsightResult`
  - `function cloudFrontLogKeyDate(key: string): string | null` — extracts `YYYY-MM-DD` from a partitioned log key (`.../<dist>/YYYY/MM/DD/HH/...`), else `null`.
  - `function filterLogKeys(keys: string[], opts: { since?: string }): string[]` — keeps `.gz` keys whose partition date is `>= since` (or all if no `since` / undatable).
  - `function dateDaysAgo(days: number, now: Date): string` — `YYYY-MM-DD` for `now - days`.

**Metric definition (refines the spec's "prefix filter" to be a page-view count, not asset noise):** a *hit* is a successful (`sc-status` 2xx/3xx) request from a non-bot User-Agent whose `cs-uri-stem` is under `/<code>/` **and** is a page view (ends in `.html` or `/`). Asset requests (`.css`, `.js`, images) are excluded so the count reflects page opens. *Unique visitors* = distinct `c-ip` among those hits.

- [ ] **Step 1: Write the failing test**

```ts
// test/insight.test.ts
import { describe, it, expect } from "vitest";
import {
  aggregateInsight,
  cloudFrontLogKeyDate,
  filterLogKeys,
  dateDaysAgo,
} from "../src/lib/insight.js";
import type { LogRecord } from "../src/lib/cflog.js";

function rec(p: Partial<LogRecord>): LogRecord {
  return {
    date: "2026-07-11",
    time: "00:00:00",
    cIp: "1.1.1.1",
    uriStem: "/abc/index.html",
    status: "200",
    userAgent: "Mozilla/5.0",
    edgeResult: "Hit",
    ...p,
  };
}

describe("aggregateInsight", () => {
  it("counts page-view hits under the code prefix and approx unique IPs", () => {
    const recs = [
      rec({ cIp: "1.1.1.1", uriStem: "/abc/index.html" }),
      rec({ cIp: "2.2.2.2", uriStem: "/abc/index.html" }),
      rec({ cIp: "1.1.1.1", uriStem: "/abc/index.html", date: "2026-07-12" }),
      rec({ uriStem: "/abc/style.css" }), // asset -> excluded
      rec({ uriStem: "/other/index.html" }), // different code -> excluded
    ];
    const r = aggregateInsight(recs, "abc");
    expect(r.hits).toBe(3);
    expect(r.uniqueVisitors).toBe(2);
    expect(r.since).toBe("2026-07-11");
    expect(r.until).toBe("2026-07-12");
  });

  it("excludes bots and non-2xx/3xx statuses", () => {
    const recs = [
      rec({ userAgent: "Googlebot/2.1" }),
      rec({ status: "404" }),
      rec({ cIp: "9.9.9.9" }),
    ];
    const r = aggregateInsight(recs, "abc");
    expect(r.hits).toBe(1);
    expect(r.uniqueVisitors).toBe(1);
  });

  it("returns zeros and null range when nothing matches", () => {
    expect(aggregateInsight([], "abc")).toEqual({
      code: "abc",
      hits: 0,
      uniqueVisitors: 0,
      since: null,
      until: null,
    });
  });

  it("counts nested-slug page views", () => {
    const r = aggregateInsight(
      [rec({ uriStem: "/team/q1/report/index.html" })],
      "team/q1/report",
    );
    expect(r.hits).toBe(1);
  });
});

describe("log key selection", () => {
  it("extracts the partition date from a log key", () => {
    expect(
      cloudFrontLogKeyDate("E123ABC/2026/07/11/14/E123ABC.2026-07-11-14.abc.gz"),
    ).toBe("2026-07-11");
    expect(cloudFrontLogKeyDate("no-date-here.gz")).toBeNull();
  });

  it("filters to .gz keys on/after `since`", () => {
    const keys = [
      "d/2026/07/10/00/a.gz",
      "d/2026/07/11/00/b.gz",
      "d/2026/07/12/00/c.gz",
      "d/2026/07/12/00/note.txt",
    ];
    expect(filterLogKeys(keys, { since: "2026-07-11" })).toEqual([
      "d/2026/07/11/00/b.gz",
      "d/2026/07/12/00/c.gz",
    ]);
    expect(filterLogKeys(keys, {})).toEqual([
      "d/2026/07/10/00/a.gz",
      "d/2026/07/11/00/b.gz",
      "d/2026/07/12/00/c.gz",
    ]);
  });

  it("computes a date N days before a fixed now", () => {
    expect(dateDaysAgo(7, new Date("2026-07-11T00:00:00Z"))).toBe("2026-07-04");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/insight.test.ts`
Expected: FAIL — module/exports missing.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/lib/insight.ts
import type { LogRecord } from "./cflog.js";

export interface InsightResult {
  code: string;
  hits: number;
  uniqueVisitors: number;
  since: string | null;
  until: string | null;
}

const BOT_RE =
  /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|headless|monitor|curl|wget|python-requests|pingdom|uptime/i;

function isPageView(uriStem: string, prefix: string): boolean {
  return (
    uriStem.startsWith(prefix) &&
    (uriStem.endsWith(".html") || uriStem.endsWith("/"))
  );
}

/** Per-document page-view hits + approximate unique visitors (by client IP). */
export function aggregateInsight(
  records: LogRecord[],
  code: string,
): InsightResult {
  const prefix = `/${code}/`;
  const ips = new Set<string>();
  let hits = 0;
  let since: string | null = null;
  let until: string | null = null;

  for (const r of records) {
    if (!/^[23]/.test(r.status)) continue;
    if (BOT_RE.test(r.userAgent)) continue;
    if (!isPageView(r.uriStem, prefix)) continue;
    hits++;
    if (r.cIp) ips.add(r.cIp);
    if (since === null || r.date < since) since = r.date;
    if (until === null || r.date > until) until = r.date;
  }

  return { code, hits, uniqueVisitors: ips.size, since, until };
}

/** Extract YYYY-MM-DD from a partitioned CloudFront log key, else null. */
export function cloudFrontLogKeyDate(key: string): string | null {
  const m = key.match(/\/(\d{4})\/(\d{2})\/(\d{2})\//);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** Keep .gz log keys whose partition date is >= since (all if no since). */
export function filterLogKeys(
  keys: string[],
  opts: { since?: string },
): string[] {
  return keys.filter((k) => {
    if (!k.endsWith(".gz")) return false;
    if (!opts.since) return true;
    const d = cloudFrontLogKeyDate(k);
    return d === null ? true : d >= opts.since;
  });
}

/** YYYY-MM-DD for (now - days), UTC. */
export function dateDaysAgo(days: number, now: Date): string {
  const d = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/insight.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/insight.ts test/insight.test.ts
git commit -m "feat: insight aggregation + log-key date selection (#43)"
```

---

## Task 3: Raw-bytes S3 getter (`src/lib/aws.ts`)

**Files:**
- Modify: `src/lib/aws.ts` (add after `getJson`)
- Test: covered by Task 5's command test (mock returns gzipped bytes).

**Interfaces:**
- Produces: `function getObjectBytes(s3: S3Client, bucket: string, key: string): Promise<Buffer>`

- [ ] **Step 1: Add the implementation**

```ts
// src/lib/aws.ts — append after getJson
export async function getObjectBytes(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!res.Body) {
    throw new Error(`Empty response body for ${key}`);
  }
  const bytes = await (
    res.Body as { transformToByteArray(): Promise<Uint8Array> }
  ).transformToByteArray();
  return Buffer.from(bytes);
}
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/aws.ts
git commit -m "feat: getObjectBytes S3 helper for gzip log reads (#43)"
```

---

## Task 4: Config `logBucket` — interface + resolveConfig threading + init import

**Files:**
- Modify: `src/lib/config.ts` (add field to `Config`; thread `logBucket` through the cloudfront branches of `resolveConfig`)
- Modify: `src/commands/init.ts` (read optional output)
- Test: `test/config.test.ts`, `test/init.test.ts`

**Interfaces:**
- Produces: `Config.logBucket?: string` (cloudfront-only, optional for backward compat), populated by `resolveConfig` from `HOSTDOC_LOG_BUCKET` env or the config file, and written by `init` from the `log_bucket_name` Terraform output.
- Consumes: `readTerraformOutputs` output map in `init.ts`.

**Why resolveConfig must thread it:** `resolveConfig` reconstructs `Config` from merged fields and its cloudfront branches (forced-mode and derived) currently return only `{ mode, bucket, region, domain, distributionId }`. Without adding `logBucket` here, a value saved in `config.json` by `init` is dropped at runtime and `cfg.logBucket` is always `undefined`. `logBucket` is NOT an `Overrides`/CLI-flag field for this slice — env + file only (consistent with hostdoc's precedence for non-flag fields like `serveRoot`).

- [ ] **Step 1: Write the failing tests**

```ts
// test/config.test.ts — add near the other cloudfront resolveConfig tests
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
```

```ts
// test/init.test.ts — new cases (adapt to the file's existing output-mock style)
it("imports log_bucket_name into the config when present", () => {
  // Add log_bucket_name: { value: "my-logs" } alongside the existing mocked
  // outputs (bucket_name/region/distribution_id/site_domain).
  const cfg = runInit({ dir: "/fake" });
  expect(cfg.logBucket).toBe("my-logs");
});

it("leaves logBucket undefined when the output is absent (legacy infra)", () => {
  // Mock outputs WITHOUT log_bucket_name.
  const cfg = runInit({ dir: "/fake" });
  expect(cfg.logBucket).toBeUndefined();
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/config.test.ts test/init.test.ts`
Expected: FAIL — `logBucket` undefined (resolveConfig drops it; init doesn't set it).

- [ ] **Step 3: Implement**

```ts
// src/lib/config.ts — add to interface Config, in the cloudfront group
  distributionId?: string; // cloudfront
  domain?: string; // cloudfront
  logBucket?: string; // cloudfront access-log bucket (optional; enables `insight`)
```

```ts
// src/lib/config.ts — in resolveConfig, alongside the other field merges
// (near serveRoot/host/port/scheme), add:
  const logBucket = process.env.HOSTDOC_LOG_BUCKET ?? file?.logBucket;
```

```ts
// src/lib/config.ts — add `logBucket` to BOTH cloudfront return objects:
//   1) the forced-mode branch: `if (forced === "cloudfront") { ... return {`
//   2) the derived branch:     `if (domain && distributionId) { ... return {`
// Each becomes:
    return { mode: "cloudfront", bucket, region, domain, distributionId, logBucket };
```

```ts
// src/commands/init.ts — after building cfg, before saveConfig
  const logBucket = outputs["log_bucket_name"]?.value;
  if (typeof logBucket === "string" && logBucket) {
    cfg.logBucket = logBucket;
  }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/config.test.ts test/init.test.ts`
Expected: PASS (including the existing config/init cases — no regression).

- [ ] **Step 5: Commit**

```bash
git add src/lib/config.ts src/commands/init.ts test/config.test.ts test/init.test.ts
git commit -m "feat: thread cloudfront logBucket through resolveConfig + init (#43)"
```

---

## Task 5: `runInsight` command (`src/commands/insight.ts`)

**Files:**
- Create: `src/commands/insight.ts`
- Test: `test/insight-command.test.ts`

**Interfaces:**
- Consumes: `resolveConfig`/`Overrides` (`../lib/config.js`), `isValidPath`/`isValidCode` (`../lib/code.js`), `makeS3`/`listKeys`/`getObjectBytes` (`../lib/aws.js`), `parseCloudFrontLog` (`../lib/cflog.js`), `aggregateInsight`/`filterLogKeys`/`dateDaysAgo` (`../lib/insight.js`), `gunzipSync` (`node:zlib`).
- Produces:
  - `interface InsightArgs { code: string; days?: number; since?: string; profile?: string; }`
  - `function runInsight(args: InsightArgs & Overrides): Promise<string>` — returns the formatted table.

Behavior: resolve config; require `mode === "cloudfront"` else throw a clear error; require `logBucket` else throw a re-provision hint; validate `code`; compute `since` = `args.since ?? (args.days ? dateDaysAgo(args.days, new Date()) : undefined)`; list log keys, `filterLogKeys`; get + gunzip + parse each; aggregate; format. A single unreadable/corrupt log object is skipped (a warning to stderr), never fatal.

- [ ] **Step 1: Write the failing test**

```ts
// test/insight-command.test.ts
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
});
```

Note: `HOSTDOC_LOG_BUCKET` here is honored by `resolveConfig` (Task 4) — it populates `cfg.logBucket`, so `runInsight` reads only `cfg.logBucket` (no separate env read). The env var is the legitimate override path for `logBucket`, mirroring how the test sets the other cloudfront fields via `HOSTDOC_*`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/insight-command.test.ts`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement**

```ts
// src/commands/insight.ts
import { gunzipSync } from "node:zlib";
import { resolveConfig, type Overrides } from "../lib/config.js";
import { isValidPath, isValidCode } from "../lib/code.js";
import { makeS3, listKeys, getObjectBytes } from "../lib/aws.js";
import { parseCloudFrontLog, type LogRecord } from "../lib/cflog.js";
import {
  aggregateInsight,
  filterLogKeys,
  dateDaysAgo,
  type InsightResult,
} from "../lib/insight.js";

export interface InsightArgs {
  code: string;
  days?: number;
  since?: string;
  profile?: string;
}

function formatInsight(r: InsightResult, filesScanned: number): string {
  const range =
    r.since && r.until ? `${r.since} → ${r.until}` : "no matching requests yet";
  return [
    `${r.code}  —  cloudfront`,
    `  hits            ${r.hits}`,
    `  unique visitors ~${r.uniqueVisitors}   (approx, by client IP)`,
    `  range           ${range} (${filesScanned} log file(s) scanned)`,
    `  note            CloudFront logs lag minutes–hours; bots filtered; unique is an IP approximation.`,
  ].join("\n");
}

export async function runInsight(args: InsightArgs & Overrides): Promise<string> {
  const cfg = resolveConfig(args);
  if (cfg.mode !== "cloudfront") {
    throw new Error(
      `insight currently supports cloudfront mode only (resolved mode: ${cfg.mode}).`,
    );
  }
  const logBucket = cfg.logBucket;
  if (!logBucket) {
    throw new Error(
      "No access-log bucket configured. Re-run `hostdoc provision` to enable " +
        "CloudFront access logging, then `hostdoc init --from-terraform <dir>`.",
    );
  }
  if (!isValidPath(args.code) && !isValidCode(args.code)) {
    throw new Error(`Invalid code: ${args.code}`);
  }

  const since =
    args.since ?? (args.days ? dateDaysAgo(args.days, new Date()) : undefined);

  const s3 = makeS3({ region: cfg.region, profile: args.profile });
  const allKeys = await listKeys(s3, logBucket, "");
  const keys = filterLogKeys(allKeys, { since });

  const records: LogRecord[] = [];
  for (const key of keys) {
    try {
      const gz = await getObjectBytes(s3, logBucket, key);
      records.push(...parseCloudFrontLog(gunzipSync(gz).toString("utf8")));
    } catch (err) {
      process.stderr.write(
        `hostdoc: skipping unreadable log ${key}: ${(err as Error).message}\n`,
      );
    }
  }

  return formatInsight(aggregateInsight(records, args.code), keys.length);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/insight-command.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/commands/insight.ts test/insight-command.test.ts
git commit -m "feat: runInsight command reads+aggregates CloudFront logs (#43)"
```

---

## Task 6: Register `insight` in the CLI (`src/index.ts`)

**Files:**
- Modify: `src/index.ts` (import + command registration)
- Test: `test/smoke.test.ts` (extend the help/commands assertion if present) or add a minimal registration check.

**Interfaces:**
- Consumes: `runInsight` from `./commands/insight.js`.

- [ ] **Step 1: Add the import and command**

```ts
// src/index.ts — add with the other command imports
import { runInsight } from "./commands/insight.js";
```

```ts
// src/index.ts — add after the `open` command block, before `config`
withCommon(program.command("insight <code>"))
  .description("Show visit stats (hits + approx unique visitors) for a published document (cloudfront)")
  .option("--days <n>", "only scan the last N days of logs")
  .option("--since <date>", "only scan logs on or after YYYY-MM-DD")
  .action(async (code, opts) => {
    try {
      console.log(
        await runInsight({
          code,
          days: opts.days ? Number(opts.days) : undefined,
          since: opts.since,
          ...overrides(opts),
        }),
      );
    } catch (err) {
      fail(err);
    }
  });
```

- [ ] **Step 2: Verify it fails first (if adding a smoke assertion)**

If `test/smoke.test.ts` asserts the list of commands in `--help`, add `"insight"` to the expected set and run:
Run: `npx vitest run test/smoke.test.ts`
Expected: FAIL before the `src/index.ts` edit, PASS after. If no such assertion exists, skip to Step 3.

- [ ] **Step 3: Verify the command is wired end to end (dev CLI)**

Run:
```bash
HOSTDOC_DOMAIN=d.example.com HOSTDOC_DISTRIBUTION=E1 HOSTDOC_BUCKET=b HOSTDOC_REGION=us-east-1 \
  npm run dev --silent -- insight abc 2>&1 | head -3
```
Expected: the re-provision hint (`No access-log bucket configured...`) — proves the command is registered and reaches `runInsight` (no log bucket set). Then with `HOSTDOC_LOG_BUCKET=x` it proceeds to an AWS call (expected creds error offline) — proves wiring.

- [ ] **Step 4: Full suite + typecheck**

Run: `npm run typecheck && npx vitest run`
Expected: all pass except the pre-existing environment-dependent `test/skill.test.ts` preflight case (fails identically on `main` when local AWS creds exist; passes in CI).

- [ ] **Step 5: Commit**

```bash
git add src/index.ts test/smoke.test.ts
git commit -m "feat: register `hostdoc insight <code>` command (#43)"
```

---

## Task 7: CloudFront v2 logging infrastructure (Terraform)

**Files:**
- Modify: `infra/main.tf` (log bucket + delivery pipeline)
- Modify: `infra/outputs.tf` (`log_bucket_name` output)
- Modify: `infra/variables.tf` (`log_retention_days`)

**Note on testing:** CI has no Terraform. Verification for this task is `terraform fmt -check` + `terraform validate` locally (they need only provider init, no AWS calls). A real end-to-end check requires `terraform apply` against a live account — call that out in the PR as manual, not CI.

- [ ] **Step 1: Add the retention variable**

```hcl
# infra/variables.tf — append
variable "log_retention_days" {
  description = "Days to retain CloudFront access logs before S3 lifecycle expiry."
  type        = number
  default     = 30
}
```

- [ ] **Step 2: Add the log bucket + delivery pipeline**

```hcl
# infra/main.tf — append

# --- Access-log bucket (private; CloudFront standard logging v2 destination) ---
resource "aws_s3_bucket" "logs" {
  bucket = "${local.bucket_name}-logs"
}

resource "aws_s3_bucket_public_access_block" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "logs" {
  bucket = aws_s3_bucket.logs.id
  rule {
    id     = "expire-logs"
    status = "Enabled"
    filter {}
    expiration {
      days = var.log_retention_days
    }
  }
}

# Allow the CloudWatch vended-logs delivery service to write objects.
resource "aws_s3_bucket_policy" "logs" {
  depends_on = [aws_s3_bucket_public_access_block.logs]
  bucket     = aws_s3_bucket.logs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AWSLogsDeliveryWrite"
      Effect    = "Allow"
      Principal = { Service = "delivery.logs.amazonaws.com" }
      Action    = "s3:PutObject"
      Resource  = "${aws_s3_bucket.logs.arn}/*"
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          "s3:x-amz-acl"      = "bucket-owner-full-control"
        }
        ArnLike = {
          "aws:SourceArn" = "arn:aws:logs:us-east-1:${data.aws_caller_identity.current.account_id}:delivery-source:*"
        }
      }
    }]
  })
}

# --- Standard logging (v2) delivery pipeline (must be us-east-1) ---
resource "aws_cloudwatch_log_delivery_source" "cf" {
  provider     = aws.us_east_1
  name         = "${replace(local.site_domain, ".", "-")}-access-logs"
  log_type     = "ACCESS_LOGS"
  resource_arn = aws_cloudfront_distribution.site.arn
}

resource "aws_cloudwatch_log_delivery_destination" "cf" {
  provider      = aws.us_east_1
  name          = "${replace(local.site_domain, ".", "-")}-s3-dest"
  output_format = "w3c"

  delivery_destination_configuration {
    destination_resource_arn = aws_s3_bucket.logs.arn
  }
}

resource "aws_cloudwatch_log_delivery" "cf" {
  provider                 = aws.us_east_1
  delivery_source_name     = aws_cloudwatch_log_delivery_source.cf.name
  delivery_destination_arn = aws_cloudwatch_log_delivery_destination.cf.arn
  field_delimiter          = "\t"

  record_fields = [
    "date",
    "time",
    "c-ip",
    "cs-uri-stem",
    "sc-status",
    "cs(User-Agent)",
    "x-edge-result-type",
  ]

  s3_delivery_configuration {
    enable_hive_compatible_path = false
    suffix_path                 = "{DistributionId}/{yyyy}/{MM}/{dd}/{HH}"
  }

  depends_on = [aws_s3_bucket_policy.logs]
}
```

- [ ] **Step 3: Add the output**

```hcl
# infra/outputs.tf — append
output "log_bucket_name" {
  value = aws_s3_bucket.logs.id
}
```

- [ ] **Step 4: Validate locally**

Run (from `infra/`, requires terraform + provider init, no AWS calls):
```bash
terraform fmt -check
terraform init -backend=false
terraform validate
```
Expected: `fmt` clean, `validate` reports "Success! The configuration is valid." If `validate` flags an unknown argument on the delivery resources, reconcile against the provider docs for your pinned `hashicorp/aws` version (schema verified against current provider main).

- [ ] **Step 5: Commit**

```bash
git add infra/main.tf infra/outputs.tf infra/variables.tf
git commit -m "feat: provision CloudFront v2 access logging to a private log bucket (#43)"
```

---

## Task 8: Documentation (README privacy + usage)

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Add an `insight` section**

Insert a section documenting:
- Usage: `hostdoc insight <code>` (+ `--days N` / `--since YYYY-MM-DD`), cloudfront-only for now.
- Enabling: logging is provisioned by `hostdoc provision`; existing cloudfront users must **re-run** `hostdoc provision` then `hostdoc init --from-terraform <dir>` to gain a log bucket. Only traffic **after** enabling is captured.
- Latency: CloudFront standard logs lag minutes–hours; not real-time.
- **Privacy notice:** access logs store visitor IP addresses in the user's own S3 log bucket; hostdoc uses IPs only to approximate unique-visitor counts and does not transmit them anywhere; only a minimal field set is logged; logs auto-expire after `log_retention_days` (default 30).

Example block to include:

```markdown
### Visit stats — `hostdoc insight <code>` (cloudfront)

    hostdoc insight team/q1/report          # all available logs (~30 days)
    hostdoc insight team/q1/report --days 7 # last 7 days only

Shows page-view hits and an approximate unique-visitor count (by client IP)
for a published document, read from the CloudFront access logs in **your own**
S3 bucket.

**Enabling:** access logging is set up by `hostdoc provision`. If you provisioned
before this feature, re-run `hostdoc provision` and then
`hostdoc init --from-terraform <dir>` to add a log bucket. Only traffic after
enabling is recorded, and CloudFront logs lag minutes to hours (not real-time).

**Privacy:** logs are stored only in your S3 log bucket and contain visitor IP
addresses. hostdoc uses IPs solely to approximate unique visitors and never
sends them anywhere. Only a minimal field set is logged, and logs auto-expire
after 30 days (`log_retention_days`).
```

- [ ] **Step 2: Commit**

```bash
git add README.md
git commit -m "docs: document `hostdoc insight` usage + privacy notice (#43)"
```

---

## Self-Review (completed)

- **Spec coverage:** v2-delivery provisioning (T7) ✓; dedicated log bucket + 30-day expiry (T7) ✓; minimal fields (T7 `record_fields`) ✓; `logBucket` config + init back-compat (T4) ✓; W3C parse with dynamic `#Fields` mapping (T1) ✓; hits + approx unique + bot filter (T2) ✓; `<code>/` prefix incl. nested slug (T2) ✓; date-window scan `--days`/`--since` (T2 + T5) ✓; cloudfront-only + re-provision hint (T5) ✓; table output + latency/IP notes (T5) ✓; offline tests (T1–T6) ✓; privacy docs (T8) ✓; no-regression + CI (T6 Step 4) ✓.
- **Placeholder scan:** none — every code step shows complete code; the one env-reconciliation note (T7 Step 4) is a validation fallback, not a code placeholder.
- **Type consistency:** `LogRecord`, `InsightResult`, `parseCloudFrontLog`, `aggregateInsight`, `filterLogKeys`, `dateDaysAgo`, `getObjectBytes`, `runInsight`/`InsightArgs`, `Config.logBucket` used identically across tasks.
- **Refinement flagged:** T2 counts page views (`.html`/`/`) rather than every request under the prefix, so "hits" reflect page opens, not asset fetches — a deliberate tightening of the spec's "prefix filter", documented in T8.
