export interface Platform {
  os: "darwin" | "linux";
  arch: "amd64" | "arm64";
}

/**
 * Map Node's process.platform/arch to Caddy's download naming. Only the
 * platforms Phase 2 supports (macOS, Linux) are accepted; everything else
 * (Windows, NAS packaging) is deferred to Phase 3 with a clear error rather
 * than silently picking the wrong binary.
 */
export function detectPlatform(
  nodePlatform: string = process.platform,
  nodeArch: string = process.arch,
): Platform {
  let os: Platform["os"];
  if (nodePlatform === "darwin") os = "darwin";
  else if (nodePlatform === "linux") os = "linux";
  else
    throw new Error(
      `Automatic install is not supported on "${nodePlatform}" yet (Windows/NAS is Phase 3). ` +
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
