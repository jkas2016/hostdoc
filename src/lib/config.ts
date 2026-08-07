import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { websiteEndpoint } from "./url.js";

export type Mode = "s3-website" | "cloudfront" | "self-hosted";
const MODES: Mode[] = ["s3-website", "cloudfront", "self-hosted"];

export interface Config {
  mode: Mode;
  // cloud modes (s3-website / cloudfront)
  bucket?: string;
  region?: string;
  websiteEndpoint?: string; // s3-website
  distributionId?: string; // cloudfront
  domain?: string; // cloudfront
  logBucket?: string; // cloudfront access-log bucket (optional; enables `insight`)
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
  mode?: Mode;
}

export function configPath(): string {
  const base =
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "hostdoc", "config.json");
}

/**
 * Default Terraform working directory: a per-user, cwd-independent location so
 * one machine has a single infra dir (and a single local `terraform.tfstate`)
 * no matter where `hostdoc` is run from. Terraform state is "current state of
 * the application", so it belongs under XDG_STATE_HOME (default
 * `~/.local/state`), separate from config. Override per-invocation with `--dir`.
 */
export function infraDir(): string {
  const base =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(base, "hostdoc", "infra");
}

export function saveConfig(cfg: Config): void {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
}

export function loadConfig(): Config | null {
  const p = configPath();
  if (!existsSync(p)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`Invalid config at ${p}: not valid JSON (${(e as Error).message}).`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid config at ${p}: expected a JSON object.`);
  }
  return parsed as Config;
}

// Precedence source of a merged field. level: flag=0, env=1, file=2, absent=3
// (lower = higher precedence). Used to detect a higher-precedence field being
// shadowed by a lower-precedence one during mode derivation.
function pick<T>(
  flag: T | undefined,
  env: T | undefined,
  file: T | undefined,
): { value: T | undefined; level: number } {
  if (flag !== undefined) return { value: flag, level: 0 };
  if (env !== undefined) return { value: env, level: 1 };
  if (file !== undefined) return { value: file, level: 2 };
  return { value: undefined, level: 3 };
}

/** Merge file < env < flags, then derive mode and required fields. */
export function resolveConfig(
  flags: Overrides,
  opts: { warn?: (msg: string) => void } = {},
): Config {
  const warn =
    opts.warn ?? ((m: string) => process.stderr.write(`hostdoc: ${m}\n`));
  const file = loadConfig();
  const bucketS = pick(flags.bucket, process.env.HOSTDOC_BUCKET, file?.bucket);
  const regionS = pick(flags.region, process.env.HOSTDOC_REGION, file?.region);
  const domainS = pick(flags.domain, process.env.HOSTDOC_DOMAIN, file?.domain);
  const distS = pick(
    flags.distribution,
    process.env.HOSTDOC_DISTRIBUTION,
    file?.distributionId,
  );
  const bucket = bucketS.value;
  const region = regionS.value;
  const domain = domainS.value;
  const distributionId = distS.value;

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
  const logBucket = process.env.HOSTDOC_LOG_BUCKET ?? file?.logBucket;

  // --- Explicit mode pin (B): --mode > HOSTDOC_MODE. Never read from file. ---
  // Accept any case (e.g. S3-Website, CLOUDFRONT); normalize before matching,
  // but echo the user's original spelling in the error.
  const forcedRaw = flags.mode ?? process.env.HOSTDOC_MODE;
  const forced = forcedRaw?.toLowerCase();
  if (forcedRaw !== undefined && !MODES.includes(forced as Mode)) {
    throw new Error(
      `Invalid --mode / HOSTDOC_MODE: '${forcedRaw}'. Expected one of: ${MODES.join(", ")}.`,
    );
  }

  if (forced === "self-hosted") {
    if (!serveRoot) {
      throw new Error(
        "Forced mode 'self-hosted' requires serveRoot (--serve-root / HOSTDOC_SERVE_ROOT).",
      );
    }
    if (bucket || region || domain || distributionId) {
      warn(
        "--mode self-hosted: ignoring bucket/region/domain/distribution from config/env.",
      );
    }
    return { mode: "self-hosted", serveRoot, host, port, scheme };
  }

  if (forced === "s3-website") {
    if (!bucket || !region) {
      throw new Error(
        "Forced mode 's3-website' requires bucket and region (--bucket/--region or HOSTDOC_BUCKET/HOSTDOC_REGION).",
      );
    }
    if (domain || distributionId || serveRoot) {
      warn(
        "--mode s3-website: ignoring domain/distribution/serveRoot from config/env.",
      );
    }
    return {
      mode: "s3-website",
      bucket,
      region,
      websiteEndpoint: websiteEndpoint(bucket, region),
    };
  }

  if (forced === "cloudfront") {
    if (!domain || !distributionId) {
      throw new Error(
        "Forced mode 'cloudfront' requires domain and distributionId (--domain/--distribution or HOSTDOC_DOMAIN/HOSTDOC_DISTRIBUTION).",
      );
    }
    if (!bucket || !region) {
      throw new Error(
        "Forced mode 'cloudfront' also requires bucket and region. Run `hostdoc init --from-terraform <dir>`.",
      );
    }
    if (serveRoot) {
      warn("--mode cloudfront: ignoring serveRoot from config/env.");
    }
    return { mode: "cloudfront", bucket, region, domain, distributionId, logBucket };
  }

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

  // Exactly one of domain/distributionId set = partial cloudfront intent.
  // Without this guard it would fall through to the s3-website branch below,
  // silently dropping the domain/distribution the user asked for.
  if (Boolean(domain) !== Boolean(distributionId)) {
    throw new Error(
      domain
        ? "Incomplete cloudfront config: 'domain' set without 'distributionId'. Set --distribution / HOSTDOC_DISTRIBUTION (or run `hostdoc init --from-terraform <dir>`), or unset the domain for s3-website mode."
        : "Incomplete cloudfront config: 'distributionId' set without 'domain'. Set --domain / HOSTDOC_DOMAIN, or unset the distribution for s3-website mode.",
    );
  }

  if (domain && distributionId) {
    if (!bucket || !region) {
      throw new Error(
        "Incomplete cloudfront config: bucket and region are required. Run `hostdoc init --from-terraform <dir>`.",
      );
    }
    // Shadow (D): an s3-website field (bucket or region) supplied at higher
    // precedence than domain, yet domain still derives mode to cloudfront — the
    // field is unused for mode selection. Warn once even if both are shadowed.
    if (bucketS.level < domainS.level || regionS.level < domainS.level) {
      warn(
        "'bucket'/'region' set at higher precedence than 'domain', but 'domain' resolves the mode to cloudfront (s3-website fields ignored for mode). Use --mode s3-website to force s3-website.",
      );
    }
    return { mode: "cloudfront", bucket, region, domain, distributionId, logBucket };
  }

  if (bucket && region) {
    return {
      mode: "s3-website",
      bucket,
      region,
      websiteEndpoint: websiteEndpoint(bucket, region),
    };
  }

  throw new Error(
    "No configuration found. Run `hostdoc setup` to create infrastructure, or set --bucket/--region (or HOSTDOC_BUCKET/HOSTDOC_REGION).",
  );
}
