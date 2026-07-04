import { rmSync } from "node:fs";
import {
  removeService,
  privilegedRemoveCommands,
  caddyfilePath,
  stagedServicePath,
  isRoot as realIsRoot,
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
  deps: { installer?: Deps; isRoot?: () => boolean } = {},
): SelfHostedDeprovisionOutcome {
  const isRoot = deps.isRoot ?? realIsRoot;
  rmSync(caddyfilePath(), { force: true });
  rmSync(stagedServicePath(), { force: true });
  if (!isRoot()) {
    return { kind: "needs-privilege", privilegedCommands: privilegedRemoveCommands() };
  }
  removeService(deps.installer);
  return { kind: "removed" };
}
