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
import { mkdir, writeFile, readFile, rm, rmdir, readdir } from "node:fs/promises";
import { join, dirname, sep } from "node:path";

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

/** Pick a backend from the resolved config. */
export function makeBackend(cfg: Config, opts: { profile?: string }): StorageBackend {
  if (cfg.mode === "self-hosted") {
    if (!cfg.serveRoot) throw new Error("self-hosted config is missing serveRoot.");
    return new LocalFsBackend(cfg.serveRoot);
  }
  if (!cfg.bucket) throw new Error("cloud config is missing bucket.");
  return new S3Backend(makeS3({ region: cfg.region, profile: opts.profile }), cfg.bucket);
}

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
