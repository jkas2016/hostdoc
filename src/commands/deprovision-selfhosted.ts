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
 * kept. The privileged service removal runs only when elevated, otherwise the
 * exact privileged commands are returned.
 *
 * Ordering differs by platform. On Windows, WinSW loads its `caddy-service.xml`
 * for every command (stop/uninstall), so the service must be torn down BEFORE
 * the xml is removed — and when not elevated we leave the files untouched so the
 * stop/uninstall commands we hand the user still find the xml. On Unix the
 * staged unit is a user-writable copy (the live service file lives at
 * systemServicePath), so removing the user files up front is safe.
 */
export function runDeprovisionSelfHosted(
  deps: { installer?: Deps; isPrivileged?: () => boolean; plat?: Platform } = {},
): SelfHostedDeprovisionOutcome {
  const plat = deps.plat ?? detectPlatform();
  const privileged = deps.isPrivileged ?? (() => realIsPrivileged(plat, deps.installer));

  if (plat.os === "windows") {
    if (!privileged()) {
      return { kind: "needs-privilege", privilegedCommands: privilegedRemoveCommands(plat) };
    }
    removeService(deps.installer, plat); // WinSW needs the xml present to run
    rmSync(caddyfilePath(), { force: true });
    rmSync(stagedServicePath(plat), { force: true });
    return { kind: "removed" };
  }

  rmSync(caddyfilePath(), { force: true });
  rmSync(stagedServicePath(plat), { force: true });
  if (!privileged()) {
    return { kind: "needs-privilege", privilegedCommands: privilegedRemoveCommands(plat) };
  }
  removeService(deps.installer, plat);
  return { kind: "removed" };
}
