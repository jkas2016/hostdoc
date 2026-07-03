import { mkdirSync } from "node:fs";
import { saveConfig, type Config } from "../lib/config.js";
import { caddySnippet, nginxSnippet } from "../lib/snippet.js";

export type Server = "caddy" | "nginx";

/** Default Caddy; nginx only when explicitly requested or detected. --caddy wins. */
export function chooseServer(opts: {
  nginx?: boolean;
  caddy?: boolean;
  nginxDetected: boolean;
}): Server {
  if (opts.caddy) return "caddy";
  if (opts.nginx) return "nginx";
  return opts.nginxDetected ? "nginx" : "caddy";
}

export interface SelfHostedSetupArgs {
  serveRoot: string;
  host?: string;
  port?: number;
  scheme?: "http" | "https";
  nginx?: boolean;
  caddy?: boolean;
  nginxDetected: boolean;
}

export function runSetupSelfHosted(args: SelfHostedSetupArgs): {
  cfg: Config;
  server: Server;
  snippet: string;
  warning: string;
} {
  mkdirSync(args.serveRoot, { recursive: true });
  const cfg: Config = {
    mode: "self-hosted",
    serveRoot: args.serveRoot,
    host: args.host,
    port: args.port,
    scheme: args.scheme,
  };
  saveConfig(cfg);

  const server = chooseServer(args);
  const snippetOpts = { serveRoot: args.serveRoot, host: args.host, port: args.port };
  const snippet = server === "nginx" ? nginxSnippet(snippetOpts) : caddySnippet(snippetOpts);

  const warning = [
    "Security: hostdoc only writes into the serve directory; listing is off and /_* is blocked.",
    "Network exposure (port-forwarding, firewall, router) is your responsibility — expose only what you intend.",
  ].join("\n");

  return { cfg, server, snippet, warning };
}
