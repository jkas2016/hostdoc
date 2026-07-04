import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { saveConfig, type Config } from "../lib/config.js";
import { caddySnippet, nginxSnippet } from "../lib/snippet.js";
import { detectPlatform, type Platform } from "../lib/platform.js";
import {
  downloadCaddy,
  downloadWinsw,
  writeServiceFile,
  installService,
  privilegedInstallCommands,
  caddyfilePath,
  isPrivileged as realIsPrivileged,
  type Deps,
} from "../lib/installer.js";

const SECURITY_WARNING = [
  "Security: hostdoc only serves the serve directory; listing is off and /_* is blocked.",
  "Network exposure (port-forwarding, firewall, router) is your responsibility — expose only what you intend.",
].join("\n");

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
  const snippetOpts = {
    serveRoot: args.serveRoot,
    host: args.host,
    port: args.port,
    scheme: args.scheme,
  };
  const snippet = server === "nginx" ? nginxSnippet(snippetOpts) : caddySnippet(snippetOpts);

  return { cfg, server, snippet, warning: SECURITY_WARNING };
}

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
      kind: "needs-privilege";
      cfg: Config;
      caddyBin: string;
      reused: boolean;
      caddyfilePath: string;
      privilegedCommands: string[];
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
  deps: { installer?: Deps; isPrivileged?: () => boolean; plat?: Platform } = {},
): Promise<InstallOutcome> {
  const plat = deps.plat ?? detectPlatform(); // windows/darwin/linux (throws only on NAS)
  const privileged = deps.isPrivileged ?? (() => realIsPrivileged(plat, deps.installer));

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
    return { kind: "snippet", cfg, server, snippet, warning: SECURITY_WARNING };
  }

  // Write the Caddyfile (reuse the Phase 1 generator) to a user-writable path.
  const cfPath = caddyfilePath();
  mkdirSync(dirname(cfPath), { recursive: true });
  writeFileSync(
    cfPath,
    caddySnippet({
      serveRoot: args.serveRoot,
      host: args.host,
      port: args.port,
      scheme: args.scheme,
    }) + "\n",
  );

  const { path: caddyBin, reused } = await downloadCaddy(deps.installer, plat);
  if (plat.os === "windows") await downloadWinsw(deps.installer, plat);
  writeServiceFile(caddyBin, deps.installer, plat);

  if (!privileged()) {
    return {
      kind: "needs-privilege",
      cfg,
      caddyBin,
      reused,
      caddyfilePath: cfPath,
      privilegedCommands: privilegedInstallCommands(plat),
      warning: SECURITY_WARNING,
    };
  }

  installService(deps.installer, plat);
  return { kind: "installed", cfg, caddyBin, reused, caddyfilePath: cfPath, warning: SECURITY_WARNING };
}
