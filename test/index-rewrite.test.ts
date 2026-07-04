import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// CloudFront Function files have no module exports; load the source into a
// sandbox and expose its `handler` for testing the pure URI-rewrite logic.
function loadHandler(): (event: unknown) => any {
  const code = readFileSync("infra/index-rewrite.js", "utf8");
  const sandbox: { handler?: (event: unknown) => any } = {};
  vm.createContext(sandbox);
  vm.runInContext(`${code}\nthis.handler = handler;`, sandbox);
  return sandbox.handler!;
}

const handler = loadHandler();
const reqEvent = (uri: string, querystring: Record<string, unknown> = {}) => ({
  request: { uri, querystring, headers: {} },
});

describe("index-rewrite handler", () => {
  it("appends index.html for a trailing-slash URI", () => {
    const out = handler(reqEvent("/x7Kq2a/"));
    expect(out.uri).toBe("/x7Kq2a/index.html");
  });

  it("301-redirects an extensionless URI to add a trailing slash", () => {
    const out = handler(reqEvent("/x7Kq2a"));
    expect(out.statusCode).toBe(301);
    expect(out.statusDescription).toBe("Moved Permanently");
    expect(out.headers.location.value).toBe("/x7Kq2a/");
  });

  it("leaves a file URI with an extension untouched", () => {
    const out = handler(reqEvent("/x7Kq2a/assets/app.js"));
    expect(out.uri).toBe("/x7Kq2a/assets/app.js");
  });

  it("returns 403 for an underscore-prefixed path (meta protection)", () => {
    const out = handler(reqEvent("/_meta/x7Kq2a.json"));
    expect(out.statusCode).toBe(403);
  });

  it("appends index.html for a nested trailing-slash URI", () => {
    const out = handler(reqEvent("/team/q1/report/"));
    expect(out.uri).toBe("/team/q1/report/index.html");
  });

  it("301-redirects a nested extensionless URI to add a trailing slash", () => {
    const out = handler(reqEvent("/team/q1/report"));
    expect(out.statusCode).toBe(301);
    expect(out.headers.location.value).toBe("/team/q1/report/");
  });

  it("preserves the query string in the redirect location", () => {
    const out = handler(
      reqEvent("/x7Kq2a", { a: { value: "1" }, b: { value: "2" } }),
    );
    expect(out.headers.location.value).toBe("/x7Kq2a/?a=1&b=2");
  });

  it("omits the '?' when there is no query string", () => {
    const out = handler(reqEvent("/x7Kq2a"));
    expect(out.headers.location.value).toBe("/x7Kq2a/");
  });

  it("keeps a valueless flag parameter without '='", () => {
    const out = handler(reqEvent("/x7Kq2a", { flag: { value: "" } }));
    expect(out.headers.location.value).toBe("/x7Kq2a/?flag");
  });

  it("expands a repeated (multiValue) parameter", () => {
    const out = handler(
      reqEvent("/x7Kq2a", { k: { multiValue: [{ value: "1" }, { value: "2" }] } }),
    );
    expect(out.headers.location.value).toBe("/x7Kq2a/?k=1&k=2");
  });

  it("returns 403 for a nested underscore-prefixed meta path", () => {
    const out = handler(reqEvent("/_meta/team/q1/report.json"));
    expect(out.statusCode).toBe(403);
  });
});
