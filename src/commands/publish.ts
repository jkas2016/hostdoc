import { readFile } from "node:fs/promises";
import { resolveConfig, type Overrides } from "../lib/config.js";
import { ensureHost } from "../lib/host.js";
import { makeBackend, type StorageBackend } from "../lib/backend.js";
import { generateCode, isValidPath } from "../lib/code.js";
import { collectUploads, type Upload } from "../lib/walk.js";
import { buildMeta, metaKey, nestedMetaPrefix, extractTitle } from "../lib/meta.js";
import { buildPublicUrl } from "../lib/url.js";
import { makeCloudFront, invalidate } from "../lib/cloudfront.js";
import { mapLimit } from "../lib/concurrency.js";

const UPLOAD_CONCURRENCY = 8;

/**
 * Publish-specific fields plus the shared config Overrides. Intersecting with
 * Overrides (rather than re-listing bucket/region/domain/... by hand) keeps a
 * single source of truth: a new Overrides field flows straight to resolveConfig
 * without a second place to update.
 */
export type PublishArgs = {
  path: string;
  slug?: string;
  title?: string;
  force?: boolean;
  dryRun?: boolean;
  profile?: string;
} & Overrides;

async function uniqueCode(backend: StorageBackend): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = generateCode();
    if (!(await backend.exists(`${code}/`))) return code;
  }
  throw new Error("Could not generate a unique code after 5 attempts.");
}

async function deriveTitle(uploads: Upload[]): Promise<string | null> {
  const entry = uploads.find((u) => u.key === "index.html");
  if (!entry) return null;
  return extractTitle(await readFile(entry.absPath, "utf8"));
}

export async function runPublish(args: PublishArgs): Promise<string> {
  // args is `PublishArgs & Overrides`; resolveConfig reads only the Overrides
  // keys and ignores the publish-specific extras (path, slug, profile, ...).
  const cfg = await ensureHost(resolveConfig(args));
  const backend = makeBackend(cfg, { profile: args.profile });
  const uploads = await collectUploads(args.path);

  let code: string;
  if (args.slug) {
    if (!isValidPath(args.slug)) {
      throw new Error(
        `Invalid slug "${args.slug}". Use lowercase letters, digits, and hyphens per path segment (each segment must start alphanumeric); "/" separates nested segments.`,
      );
    }
    if (!args.dryRun) {
      const exists = await backend.exists(`${args.slug}/`);
      if (exists && !args.force) {
        throw new Error(`Slug "${args.slug}" already exists. Use --force to overwrite.`);
      }
    }
    code = args.slug;
  } else {
    code = args.dryRun ? generateCode() : await uniqueCode(backend);
  }

  if (args.dryRun) {
    return buildPublicUrl(cfg, code);
  }

  let overwritten = false;
  if (args.force) {
    const existing = await backend.list(`${code}/`);
    if (existing.length) {
      const nestedMeta = await backend.list(nestedMetaPrefix(code));
      await backend.delete([...existing, ...nestedMeta]);
      overwritten = true;
    }
  }

  await mapLimit(uploads, UPLOAD_CONCURRENCY, async (u) => {
    await backend.put(`${code}/${u.key}`, await readFile(u.absPath), u.contentType);
  });

  const title = args.title ?? (await deriveTitle(uploads));
  const meta = buildMeta({
    code,
    slug: args.slug ?? null,
    title,
    uploads,
    sourcePath: args.path,
  });
  await backend.put(
    metaKey(code),
    Buffer.from(JSON.stringify(meta, null, 2)),
    "application/json",
  );

  if (cfg.mode === "cloudfront" && cfg.distributionId && overwritten) {
    const cf = makeCloudFront({ profile: args.profile });
    await invalidate(cf, cfg.distributionId, [`/${code}/*`]);
  }

  return buildPublicUrl(cfg, code);
}
