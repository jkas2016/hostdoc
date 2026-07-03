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
