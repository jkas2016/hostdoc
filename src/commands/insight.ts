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
  if (
    args.days !== undefined &&
    (!Number.isInteger(args.days) || args.days <= 0)
  ) {
    throw new Error("--days must be a positive integer.");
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
