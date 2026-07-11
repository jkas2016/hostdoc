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
