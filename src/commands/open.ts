import { resolveConfig, type Overrides } from "../lib/config.js";
import { ensureHost } from "../lib/host.js";
import { buildPublicUrl } from "../lib/url.js";
import { openInBrowser } from "../lib/browser.js";
import { isValidPath, isValidCode } from "../lib/code.js";

export async function resolveOpenUrl(
  args: { id: string } & Overrides,
): Promise<string> {
  if (!isValidPath(args.id) && !isValidCode(args.id)) {
    throw new Error(`Invalid id: ${args.id}`);
  }
  const cfg = await ensureHost(resolveConfig(args));
  return buildPublicUrl(cfg, args.id);
}

export async function runOpen(args: { id: string } & Overrides): Promise<string> {
  const url = await resolveOpenUrl(args);
  openInBrowser(url);
  return url;
}

/** Open a just-published URL: derive its (possibly nested) path and re-open under `overrides`. */
export async function openPublishedUrl(
  url: string,
  overrides: Overrides = {},
): Promise<string> {
  const id = new URL(url).pathname.replace(/^\/+|\/+$/g, "");
  return runOpen({ id, ...overrides });
}
