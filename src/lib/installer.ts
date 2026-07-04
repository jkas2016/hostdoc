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
import { detectPlatform, caddyDownloadUrl, winswDownloadUrl, type Platform } from "./platform.js";
import { launchdPlist, systemdUnit, winswXml, LAUNCHD_LABEL, SYSTEMD_UNIT } from "./service.js";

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
  isAdmin?: () => boolean;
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
    isAdmin: () => probeWindowsAdmin(),
    ...d,
  };
}

export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** Windows admin probe: `net session` exits 0 only for an elevated session. */
function probeWindowsAdmin(): boolean {
  try {
    execFileSync("net", ["session"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** True when the current process can register a system service on this platform. */
export function isPrivileged(plat: Platform = detectPlatform(), d: Deps = {}): boolean {
  if (plat.os === "windows") return withDefaults(d).isAdmin();
  return isRoot();
}

/** User-writable Caddyfile path (served config; read by the root service). */
export function caddyfilePath(): string {
  return join(dirname(configPath()), "Caddyfile");
}

/** Windows service directory: caddy.exe + caddy-service.exe + caddy-service.xml co-located. */
export function serviceDir(): string {
  return join(dirname(configPath()), "service");
}

/** WinSW wrapper destination (renamed to caddy-service.exe per Caddy docs). */
export function winswBinDest(): string {
  return join(serviceDir(), "caddy-service.exe");
}

/** User-writable binary destination when Caddy is not already on PATH. */
export function caddyBinDest(plat: Platform = detectPlatform()): string {
  if (plat.os === "windows") return join(serviceDir(), "caddy.exe");
  return join(homedir(), ".local", "bin", "caddy");
}

/** User-writable staging path for the service file (copied to the system path). */
export function stagedServicePath(plat: Platform = detectPlatform()): string {
  if (plat.os === "windows") return join(serviceDir(), "caddy-service.xml");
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
  plat: Platform = detectPlatform(),
): Promise<{ path: string; reused: boolean }> {
  const deps = withDefaults(d);
  const existing = deps.whichCaddy();
  if (existing) return { path: existing, reused: true };
  const dest = caddyBinDest(plat);
  if (deps.exists(dest)) return { path: dest, reused: true };

  const url = caddyDownloadUrl(plat);
  const res = await deps.fetchFn(url);
  if (!res.ok) throw new Error(`Caddy download failed: HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  deps.mkdirp(dirname(dest));
  deps.writeFile(dest, buf);
  deps.chmod(dest, 0o755);
  return { path: dest, reused: false };
}

/** Download the WinSW wrapper to the service dir (skipped if already present). */
export async function downloadWinsw(
  d: Deps = {},
  plat: Platform = detectPlatform(),
): Promise<{ path: string; reused: boolean }> {
  const deps = withDefaults(d);
  const dest = winswBinDest();
  if (deps.exists(dest)) return { path: dest, reused: true };
  const res = await deps.fetchFn(winswDownloadUrl(plat));
  if (!res.ok) throw new Error(`WinSW download failed: HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  deps.mkdirp(dirname(dest));
  deps.writeFile(dest, buf);
  return { path: dest, reused: false };
}

/** Write the service file to the user-writable staging path (no privilege). */
export function writeServiceFile(
  caddyBin: string,
  d: Deps = {},
  plat: Platform = detectPlatform(),
): void {
  const deps = withDefaults(d);
  if (plat.os === "windows") {
    const staged = stagedServicePath(plat);
    deps.mkdirp(dirname(staged));
    deps.writeFile(staged, winswXml({ caddyBin, caddyfilePath: caddyfilePath() }));
    return;
  }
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
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    deps.run(winsw, ["install"]);
    deps.run(winsw, ["start"]);
    return;
  }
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
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    if (deps.exists(winsw)) {
      deps.run(winsw, ["stop"]);
      deps.run(winsw, ["uninstall"]);
    }
    return;
  }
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
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    return [`"${winsw}" install`, `"${winsw}" start`];
  }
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
  if (plat.os === "windows") {
    const winsw = winswBinDest();
    return [`"${winsw}" stop`, `"${winsw}" uninstall`];
  }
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
