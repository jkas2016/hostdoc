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
