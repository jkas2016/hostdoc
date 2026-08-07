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
