import { describe, it, expect } from "vitest";
import { caddySnippet, nginxSnippet } from "../src/lib/snippet.js";

describe("caddySnippet", () => {
  const s = caddySnippet({ serveRoot: "/srv/www", host: "docs.example.com" });
  it("roots at the serve dir", () => expect(s).toContain("root * /srv/www"));
  it("blocks /_* with 403", () => {
    expect(s).toMatch(/path \/_\*/);
    expect(s).toContain("respond @hidden 403");
  });
  it("rewrites to index.html", () => expect(s).toContain("try_files {path} {path}/index.html"));
  it("serves via file_server (listing off by default)", () => expect(s).toContain("file_server"));
});

describe("nginxSnippet", () => {
  const s = nginxSnippet({ serveRoot: "/srv/www", host: "docs.example.com", port: 8080 });
  it("roots at the serve dir and listens on the port", () => {
    expect(s).toContain("root /srv/www;");
    expect(s).toContain("listen 8080;");
  });
  it("blocks /_* with 403", () => expect(s).toContain("location ~ ^/_ { return 403; }"));
  it("rewrites to index.html", () => expect(s).toContain("try_files $uri $uri/index.html =404;"));
  it("disables directory listing", () => expect(s).toContain("autoindex off;"));
});
