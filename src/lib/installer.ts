import { execFileSync } from "node:child_process";
import {
  writeFileSync,
  copyFileSync,
  chmodSync,
  mkdirSync,
  existsSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { configPath } from "./config.js";
import { whichPath } from "./which.js";
import { detectPlatform, caddyDownloadUrl, type Platform } from "./platform.js";
import { launchdPlist, systemdUnit, LAUNCHD_LABEL, SYSTEMD_UNIT } from "./service.js";

/** Injection seam so tests never execute commands, fetch, or touch system paths. */
export interface Deps {
  run?: (cmd: string, args: string[]) => void;
  fetchFn?: typeof fetch;
  writeFile?: (p: string, data: Buffer | string) => void;
  copy?: (src: string, dst: string) => void;
  chmod?: (p: string, mode: number) => void;
  mkdirp?: (p: string) => void;
  exists?: (p: string) => boolean;
  remove?: (p: string) => void;
  whichCaddy?: () => string | null;
}

function withDefaults(d: Deps): Required<Deps> {
  return {
    run: (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" }),
    fetchFn: (...a) => fetch(...a),
    writeFile: (p, data) => writeFileSync(p, data),
    copy: (src, dst) => copyFileSync(src, dst),
    chmod: (p, mode) => chmodSync(p, mode),
    mkdirp: (p) => mkdirSync(p, { recursive: true }),
    exists: (p) => existsSync(p),
    remove: (p) => rmSync(p, { force: true }),
    whichCaddy: () => whichPath("caddy"),
    ...d,
  };
}

export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** User-writable Caddyfile path (served config; read by the root service). */
export function caddyfilePath(): string {
  return join(dirname(configPath()), "Caddyfile");
}

/** User-writable binary destination when Caddy is not already on PATH. */
export function caddyBinDest(): string {
  return join(homedir(), ".local", "bin", "caddy");
}

/** User-writable staging path for the service file (copied to the system path). */
export function stagedServicePath(plat: Platform = detectPlatform()): string {
  const base = dirname(configPath());
  return plat.os === "darwin"
    ? join(base, `${LAUNCHD_LABEL}.plist`)
    : join(base, `${SYSTEMD_UNIT}.service`);
}

/** Privileged system location the service file must live in to survive reboot. */
export function systemServicePath(plat: Platform = detectPlatform()): string {
  return plat.os === "darwin"
    ? `/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`
    : `/etc/systemd/system/${SYSTEMD_UNIT}.service`;
}

/** Reuse caddy on PATH; else download the static binary to a user path. */
export async function downloadCaddy(
  d: Deps = {},
): Promise<{ path: string; reused: boolean }> {
  const deps = withDefaults(d);
  const existing = deps.whichCaddy();
  if (existing) return { path: existing, reused: true };
  const dest = caddyBinDest();
  if (deps.exists(dest)) return { path: dest, reused: true };

  const url = caddyDownloadUrl(detectPlatform());
  const res = await deps.fetchFn(url);
  if (!res.ok) throw new Error(`Caddy download failed: HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  deps.mkdirp(dirname(dest));
  deps.writeFile(dest, buf);
  deps.chmod(dest, 0o755);
  return { path: dest, reused: false };
}

/** Write the service file to the user-writable staging path (no privilege). */
export function writeServiceFile(
  caddyBin: string,
  d: Deps = {},
  plat: Platform = detectPlatform(),
): void {
  const deps = withDefaults(d);
  const content =
    plat.os === "darwin"
      ? launchdPlist({ caddyBin, caddyfilePath: caddyfilePath() })
      : systemdUnit({ caddyBin, caddyfilePath: caddyfilePath() });
  const staged = stagedServicePath(plat);
  deps.mkdirp(dirname(staged));
  deps.writeFile(staged, content);
}

/** Copy the staged service file into place and enable it (requires root). */
export function installService(d: Deps = {}, plat: Platform = detectPlatform()): void {
  const deps = withDefaults(d);
  deps.copy(stagedServicePath(plat), systemServicePath(plat));
  if (plat.os === "darwin") {
    deps.run("launchctl", ["bootstrap", "system", systemServicePath(plat)]);
  } else {
    deps.run("systemctl", ["daemon-reload"]);
    deps.run("systemctl", ["enable", "--now", SYSTEMD_UNIT]);
  }
}

/** Disable/stop the service and remove the system service file (requires root). */
export function removeService(d: Deps = {}, plat: Platform = detectPlatform()): void {
  const deps = withDefaults(d);
  const sys = systemServicePath(plat);
  if (plat.os === "darwin") {
    if (deps.exists(sys)) {
      deps.run("launchctl", ["bootout", `system/${LAUNCHD_LABEL}`]);
      deps.remove(sys);
    }
  } else {
    if (deps.exists(sys)) {
      deps.run("systemctl", ["disable", "--now", SYSTEMD_UNIT]);
      deps.remove(sys);
      deps.run("systemctl", ["daemon-reload"]);
    }
  }
}

/** Exact privileged commands to finish install when hostdoc is not run as root. */
export function privilegedInstallCommands(plat: Platform = detectPlatform()): string[] {
  const staged = stagedServicePath(plat);
  const sys = systemServicePath(plat);
  if (plat.os === "darwin") {
    return [`sudo cp ${staged} ${sys}`, `sudo launchctl bootstrap system ${sys}`];
  }
  return [
    `sudo cp ${staged} ${sys}`,
    "sudo systemctl daemon-reload",
    `sudo systemctl enable --now ${SYSTEMD_UNIT}`,
  ];
}

/** Exact privileged commands to remove the system service when not run as root. */
export function privilegedRemoveCommands(plat: Platform = detectPlatform()): string[] {
  const sys = systemServicePath(plat);
  if (plat.os === "darwin") {
    return [`sudo launchctl bootout system/${LAUNCHD_LABEL}`, `sudo rm -f ${sys}`];
  }
  return [
    `sudo systemctl disable --now ${SYSTEMD_UNIT}`,
    `sudo rm -f ${sys}`,
    "sudo systemctl daemon-reload",
  ];
}
