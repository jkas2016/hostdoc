import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { saveConfig, type Config } from "../lib/config.js";
import { caddySnippet, nginxSnippet } from "../lib/snippet.js";
import { detectPlatform } from "../lib/platform.js";
import {
  downloadCaddy,
  writeServiceFile,
  installService,
  sudoInstallCommands,
  caddyfilePath,
  isRoot as realIsRoot,
  type Deps,
} from "../lib/installer.js";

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

const INSTALL_WARNING = [
  "Security: hostdoc only serves the serve directory; listing is off and /_* is blocked.",
  "Network exposure (port-forwarding, firewall, router) is your responsibility — expose only what you intend.",
].join("\n");

export type InstallOutcome =
  | { kind: "snippet"; cfg: Config; server: Server; snippet: string; warning: string }
  | {
      kind: "installed";
      cfg: Config;
      caddyBin: string;
      reused: boolean;
      caddyfilePath: string;
      warning: string;
    }
  | {
      kind: "needs-root";
      cfg: Config;
      caddyBin: string;
      reused: boolean;
      caddyfilePath: string;
      sudoCommands: string[];
      warning: string;
    };

/**
 * Auto-install path for `hostdoc setup --install`. Caddy only — an nginx choice
 * falls back to the manual snippet (nginx is not a single static binary).
 * Non-privileged prep (config, Caddyfile, binary, staged service file) runs as
 * the user; the privileged service step runs only when root, otherwise the
 * exact sudo commands are returned for the user to run.
 */
export async function runInstallSelfHosted(
  args: SelfHostedSetupArgs,
  deps: { installer?: Deps; isRoot?: () => boolean } = {},
): Promise<InstallOutcome> {
  const plat = detectPlatform(); // throws on win32 before any side effect
  const isRoot = deps.isRoot ?? realIsRoot;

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
  if (server === "nginx") {
    const snippet = nginxSnippet({
      serveRoot: args.serveRoot,
      host: args.host,
      port: args.port,
    });
    return { kind: "snippet", cfg, server, snippet, warning: INSTALL_WARNING };
  }

  // Write the Caddyfile (reuse the Phase 1 generator) to a user-writable path.
  const cfPath = caddyfilePath();
  mkdirSync(dirname(cfPath), { recursive: true });
  writeFileSync(
    cfPath,
    caddySnippet({ serveRoot: args.serveRoot, host: args.host, port: args.port }) + "\n",
  );

  const { path: caddyBin, reused } = await downloadCaddy(deps.installer);
  writeServiceFile(caddyBin, deps.installer, plat);

  if (!isRoot()) {
    return {
      kind: "needs-root",
      cfg,
      caddyBin,
      reused,
      caddyfilePath: cfPath,
      sudoCommands: sudoInstallCommands(plat),
      warning: INSTALL_WARNING,
    };
  }

  installService(deps.installer, plat);
  return { kind: "installed", cfg, caddyBin, reused, caddyfilePath: cfPath, warning: INSTALL_WARNING };
}
