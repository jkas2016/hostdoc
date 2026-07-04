import { rmSync } from "node:fs";
import { detectPlatform, type Platform } from "../lib/platform.js";
import {
  removeService,
  privilegedRemoveCommands,
  caddyfilePath,
  stagedServicePath,
  isPrivileged as realIsPrivileged,
  type Deps,
} from "../lib/installer.js";

export type SelfHostedDeprovisionOutcome =
  | { kind: "removed" }
  | { kind: "needs-privilege"; privilegedCommands: string[] };

/**
 * Tear down a self-hosted install: stop + unregister the service and remove its
 * files. Published files (serveRoot) and the Caddy binary are intentionally
 * kept. User-owned files (Caddyfile + staged unit) are removed here; the
 * privileged system-service removal runs only when root, otherwise the exact
 * sudo commands are returned.
 */
export function runDeprovisionSelfHosted(
  deps: { installer?: Deps; isPrivileged?: () => boolean; plat?: Platform } = {},
): SelfHostedDeprovisionOutcome {
  const plat = deps.plat ?? detectPlatform();
  const privileged = deps.isPrivileged ?? (() => realIsPrivileged(plat, deps.installer));
  rmSync(caddyfilePath(), { force: true });
  rmSync(stagedServicePath(plat), { force: true });
  if (!privileged()) {
    return { kind: "needs-privilege", privilegedCommands: privilegedRemoveCommands(plat) };
  }
  removeService(deps.installer, plat);
  return { kind: "removed" };
}
