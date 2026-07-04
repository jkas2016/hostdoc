export interface Platform {
  os: "darwin" | "linux" | "windows";
  arch: "amd64" | "arm64";
}

/**
 * Map Node's process.platform/arch to Caddy's download naming. macOS, Linux, and
 * Windows are supported (Windows uses WinSW to register the service); other
 * platforms (NAS packaging) are deferred with a clear error rather than silently
 * picking the wrong binary.
 */
export function detectPlatform(
  nodePlatform: string = process.platform,
  nodeArch: string = process.arch,
): Platform {
  let os: Platform["os"];
  if (nodePlatform === "darwin") os = "darwin";
  else if (nodePlatform === "linux") os = "linux";
  else if (nodePlatform === "win32") os = "windows";
  else
    throw new Error(
      `Automatic install is not supported on "${nodePlatform}" yet (NAS packaging is Phase 3). ` +
        "Use `hostdoc setup --serve-root <path>` to emit a manual web-server snippet instead.",
    );

  let arch: Platform["arch"];
  if (nodeArch === "x64") arch = "amd64";
  else if (nodeArch === "arm64") arch = "arm64";
  else throw new Error(`Unsupported CPU arch "${nodeArch}" (need x64 or arm64).`);

  return { os, arch };
}

/** Caddy's official static-binary download service (returns the binary). */
export function caddyDownloadUrl(plat: Platform): string {
  return `https://caddyserver.com/api/download?os=${plat.os}&arch=${plat.arch}`;
}

/** Pinned WinSW v2.x — .NET Framework 4.6.1 build, bundled with Windows 10/11. */
export const WINSW_VERSION = "v2.12.0";

/**
 * WinSW static service wrapper (a GitHub release asset, not the Caddy API).
 * v2.x publishes only x64/x86; Windows-on-ARM runs the x64 build via emulation,
 * so we always target the x64 asset regardless of arch.
 */
export function winswDownloadUrl(_plat: Platform): string {
  return `https://github.com/winsw/winsw/releases/download/${WINSW_VERSION}/WinSW-x64.exe`;
}
