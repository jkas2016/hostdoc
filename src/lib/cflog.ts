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
