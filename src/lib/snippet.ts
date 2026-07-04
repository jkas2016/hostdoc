export interface SnippetOpts {
  serveRoot: string;
  host?: string;
  port?: number;
  scheme?: "http" | "https";
}

/** Caddyfile snippet: root, /_* block, index rewrite, static file server. */
export function caddySnippet(opts: SnippetOpts): string {
  const hostPort = opts.host
    ? opts.port
      ? `${opts.host}:${opts.port}`
      : opts.host
    : opts.port
      ? `:${opts.port}`
      : ":80";
  // Prefix an explicit scheme so Caddy serves the exact protocol hostdoc's
  // returned link uses. A bare hostname/IP triggers Caddy's Automatic HTTPS
  // (per its docs), which would mismatch the default http:// link; an explicit
  // http:// disables auto-HTTPS, and https:// opts into it deliberately.
  const site = `${opts.scheme ?? "http"}://${hostPort}`;
  return [
    `${site} {`,
    `\troot * ${opts.serveRoot}`,
    `\t# Block hostdoc's private sidecars (/_meta and any /_*).`,
    `\t@hidden path /_*`,
    `\trespond @hidden 403`,
    `\t# Serve index.html for directory / extensionless URIs.`,
    `\ttry_files {path} {path}/index.html`,
    `\tfile_server`,
    `}`,
  ].join("\n");
}

/** nginx server block: root, /_* block, index rewrite, listing off. */
export function nginxSnippet(opts: SnippetOpts): string {
  const listen = opts.port ?? 80;
  const serverName = opts.host ?? "_";
  return [
    `server {`,
    `\tlisten ${listen};`,
    `\tserver_name ${serverName};`,
    `\troot ${opts.serveRoot};`,
    `\tautoindex off;`,
    `\tindex index.html;`,
    `\t# Block hostdoc's private sidecars (/_meta and any /_*).`,
    `\tlocation ~ ^/_ { return 403; }`,
    `\t# Serve index.html for directory / extensionless URIs.`,
    `\tlocation / { try_files $uri $uri/index.html =404; }`,
    `}`,
  ].join("\n");
}
