#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command, type OptionValues } from "commander";
import { runSetup } from "./commands/setup.js";
import { runInit } from "./commands/init.js";
import { runProvision } from "./commands/provision.js";
import { runDeprovision } from "./commands/deprovision.js";
import { runDeprovisionSelfHosted } from "./commands/deprovision-selfhosted.js";
import { infraDir, resolveConfig, type Mode } from "./lib/config.js";
import { runPublish } from "./commands/publish.js";
import { listDocs, formatRows } from "./commands/list.js";
import { runRm } from "./commands/rm.js";
import { runOpen, openPublishedUrl } from "./commands/open.js";
import { runInsight } from "./commands/insight.js";
import { describeConfig } from "./commands/config.js";
import { runSetupSelfHosted, runInstallSelfHosted } from "./commands/setup-selfhosted.js";
import { onPath } from "./lib/which.js";

// package.json lives outside rootDir (src), so read it at runtime instead of
// importing it. From dist/index.js or src/index.ts, `../package.json` is the
// package root's manifest in both the built and dev (tsx) entry points.
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const program = new Command();
program
  .name("hostdoc")
  .description("Publish a local HTML file or folder to your own AWS and get a short link.")
  .version(version, "-v, --version", "output the version number");

function fail(err: unknown): never {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
}

/** Credential + config-override options shared by commands that resolve config. */
function withCommon(cmd: Command): Command {
  return cmd
    .option("--profile <name>", "AWS profile")
    .option("--region <region>", "AWS region")
    .option("--bucket <name>", "override bucket")
    .option("--domain <domain>", "override domain (cloudfront mode)")
    .option("--distribution <id>", "override distribution id (cloudfront mode)")
    .option("--serve-root <path>", "local serve directory (self-hosted mode)")
    .option("--host <host>", "public host: DDNS/domain/static IP (self-hosted mode)")
    .option("--port <port>", "non-standard port (self-hosted mode)")
    .option("--scheme <scheme>", "http|https (self-hosted mode)")
    .option(
      "--mode <mode>",
      "force hosting mode: s3-website|cloudfront|self-hosted",
    );
}

function overrides(o: OptionValues) {
  return {
    profile: o.profile as string | undefined,
    region: o.region as string | undefined,
    bucket: o.bucket as string | undefined,
    domain: o.domain as string | undefined,
    distribution: o.distribution as string | undefined,
    serveRoot: o.serveRoot as string | undefined,
    host: o.host as string | undefined,
    port: o.port ? Number(o.port) : undefined,
    scheme: o.scheme as "http" | "https" | undefined,
    mode: o.mode as Mode | undefined,
  };
}

program
  .command("setup")
  .description("Create hosting infra and save config: s3-website (--bucket/--region) or self-hosted (--serve-root)")
  .option("--bucket <name>", "bucket name to create (s3-website)")
  .option("--region <region>", "AWS region for the bucket (s3-website)")
  .option("--profile <name>", "AWS profile")
  .option("--serve-root <path>", "local serve directory (self-hosted)")
  .option("--host <host>", "public host: DDNS/domain/static IP (self-hosted)")
  .option("--port <port>", "non-standard port (self-hosted)")
  .option("--scheme <scheme>", "http|https (self-hosted)")
  .option("--nginx", "emit an nginx config snippet (self-hosted)")
  .option("--caddy", "emit a Caddy config snippet even if nginx is detected (self-hosted)")
  .option("--install", "download + install Caddy and register a boot service (self-hosted)")
  .action(async (opts) => {
    try {
      if (opts.serveRoot && opts.install) {
        const outcome = await runInstallSelfHosted({
          serveRoot: opts.serveRoot,
          host: opts.host,
          port: opts.port ? Number(opts.port) : undefined,
          scheme: opts.scheme,
          nginx: opts.nginx,
          caddy: opts.caddy,
          nginxDetected: onPath("nginx"),
        });
        if (outcome.kind === "snippet") {
          console.log(`Configured self-hosted mode; serve root: ${outcome.cfg.serveRoot}`);
          console.log(
            "\nnginx is not auto-installed (not a single static binary). Add this nginx config, then reload nginx:\n",
          );
          console.log(outcome.snippet);
          console.log(`\n${outcome.warning}`);
          return;
        }
        console.log(
          `Configured self-hosted mode; serve root: ${outcome.cfg.serveRoot}`,
        );
        console.log(
          `Caddy: ${outcome.caddyBin}${outcome.reused ? " (reused)" : " (downloaded)"}`,
        );
        console.log(`Caddyfile: ${outcome.caddyfilePath}`);
        if (outcome.kind === "needs-privilege") {
          console.log(
            process.platform === "win32"
              ? "\nOpen an elevated (Administrator) PowerShell and run:\n"
              : "\nRun these as root to register the boot service:\n",
          );
          for (const cmd of outcome.privilegedCommands) console.log(`  ${cmd}`);
        } else {
          console.log("\nCaddy service installed and started (survives reboot).");
        }
        console.log(`\n${outcome.warning}`);
        return;
      }
      if (opts.serveRoot) {
        const { cfg, server, snippet, warning } = runSetupSelfHosted({
          serveRoot: opts.serveRoot,
          host: opts.host,
          port: opts.port ? Number(opts.port) : undefined,
          scheme: opts.scheme,
          nginx: opts.nginx,
          caddy: opts.caddy,
          nginxDetected: onPath("nginx"),
        });
        console.log(`Configured self-hosted mode; serve root: ${cfg.serveRoot}`);
        console.log(`\nAdd this ${server} config, then reload your web server:\n`);
        console.log(snippet);
        console.log(`\n${warning}`);
        return;
      }
      if (!opts.bucket || !opts.region) {
        throw new Error(
          "setup requires --bucket and --region (s3-website), or --serve-root (self-hosted).",
        );
      }
      const cfg = await runSetup({
        bucket: opts.bucket,
        region: opts.region,
        profile: opts.profile,
      });
      console.log(`Created s3-website bucket "${cfg.bucket}".`);
      console.log(`Public base: ${cfg.websiteEndpoint}/`);
      console.log("Note: this bucket serves content publicly over HTTP.");
    } catch (err) {
      fail(err);
    }
  });

program
  .command("init")
  .description("Import domain (Terraform) infra outputs and write a cloudfront config")
  .requiredOption("--from-terraform <dir>", "path to the Terraform infra directory")
  .action((opts) => {
    try {
      const cfg = runInit({ dir: opts.fromTerraform });
      console.log(
        `Wrote cloudfront config for ${cfg.domain} (distribution ${cfg.distributionId}).`,
      );
    } catch (err) {
      fail(err);
    }
  });

program
  .command("provision")
  .description("Provision domain infra via Terraform (init + apply) and write a cloudfront config")
  .option("--dir <dir>", "Terraform infra directory (default: per-user state dir)", infraDir())
  .option("--hosted-zone <zone>", "existing Route53 hosted zone (domain mode)")
  .option("--subdomain <sub>", "subdomain; the site is <subdomain>.<hosted-zone>")
  .option("--region <region>", "AWS region for the S3 bucket (cert is always us-east-1)")
  .option("--price-class <class>", "CloudFront price class (default PriceClass_100)")
  .option("--approve", "auto-approve terraform apply (non-interactive; for agents/automation)")
  .action((opts) => {
    try {
      const cfg = runProvision({
        dir: opts.dir,
        approve: opts.approve,
        flags: {
          hostedZone: opts.hostedZone,
          subdomain: opts.subdomain,
          region: opts.region,
          priceClass: opts.priceClass,
        },
      });
      console.log(
        `Provisioned ${cfg.domain}; cloudfront config written (distribution ${cfg.distributionId}).`,
      );
    } catch (err) {
      fail(err);
    }
  });

program
  .command("deprovision")
  .description("Tear down the domain infra via Terraform (destroy)")
  .option("--dir <dir>", "Terraform infra directory (default: per-user state dir)", infraDir())
  .option("--hosted-zone <zone>", "existing Route53 hosted zone (domain mode)")
  .option("--subdomain <sub>", "subdomain; the site is <subdomain>.<hosted-zone>")
  .option("--region <region>", "AWS region for the S3 bucket (cert is always us-east-1)")
  .option("--price-class <class>", "CloudFront price class (default PriceClass_100)")
  .option("--approve", "auto-approve terraform destroy (non-interactive; for agents/automation)")
  .action((opts) => {
    try {
      let selfHosted = false;
      try {
        selfHosted = resolveConfig({}).mode === "self-hosted";
      } catch {
        // No resolvable config → cloud/terraform path (tfvars flags supply it).
      }
      if (selfHosted) {
        const outcome = runDeprovisionSelfHosted();
        if (outcome.kind === "needs-privilege") {
          console.log(
            process.platform === "win32"
              ? "Open an elevated (Administrator) PowerShell and run:\n"
              : "Run these as root to remove the Caddy service:\n",
          );
          for (const cmd of outcome.privilegedCommands) console.log(`  ${cmd}`);
        } else {
          console.log(
            "Self-hosted Caddy service removed. Published files and the Caddy binary were kept.",
          );
        }
        return;
      }
      runDeprovision({
        dir: opts.dir,
        approve: opts.approve,
        flags: {
          hostedZone: opts.hostedZone,
          subdomain: opts.subdomain,
          region: opts.region,
          priceClass: opts.priceClass,
        },
      });
      console.log(
        "Domain infrastructure destroyed. Run `hostdoc provision` to recreate it.",
      );
    } catch (err) {
      fail(err);
    }
  });

withCommon(program.command("publish <path>"))
  .description("Publish a file or folder; prints the public URL")
  .option("--slug <path>", "custom path instead of a random code; '/' allowed for nested paths (e.g. team/q1/report)")
  .option("--title <title>", "override the document title")
  .option("--force", "overwrite an existing slug")
  .option("--open", "open the URL in your browser")
  .option("--dry-run", "show the URL without uploading")
  .action(async (path, opts) => {
    try {
      const url = await runPublish({
        path,
        slug: opts.slug,
        title: opts.title,
        force: opts.force,
        dryRun: opts.dryRun,
        ...overrides(opts),
      });
      console.log(url);
      if (opts.open && !opts.dryRun) await openPublishedUrl(url, overrides(opts));
    } catch (err) {
      fail(err);
    }
  });

withCommon(program.command("list"))
  .description("List published documents")
  .action(async (opts) => {
    try {
      const rows = await listDocs(overrides(opts));
      console.log(formatRows(rows));
    } catch (err) {
      fail(err);
    }
  });

withCommon(program.command("rm <id>"))
  .description("Delete a document by code or slug")
  .option("--yes", "skip confirmation")
  .action(async (id, opts) => {
    try {
      await runRm({ id, yes: opts.yes, ...overrides(opts) });
      console.log(`Deleted ${id}.`);
    } catch (err) {
      fail(err);
    }
  });

withCommon(program.command("open <id>"))
  .description("Open a document's URL in your browser (does not verify the document exists)")
  .action(async (id, opts) => {
    try {
      console.log(await runOpen({ id, ...overrides(opts) }));
    } catch (err) {
      fail(err);
    }
  });

withCommon(program.command("insight <code>"))
  .description("Show visit stats (hits + approx unique visitors) for a published document (cloudfront)")
  .option("--days <n>", "only scan the last N days of logs")
  .option("--since <date>", "only scan logs on or after YYYY-MM-DD")
  .action(async (code, opts) => {
    try {
      console.log(
        await runInsight({
          code,
          days: opts.days ? Number(opts.days) : undefined,
          since: opts.since,
          ...overrides(opts),
        }),
      );
    } catch (err) {
      fail(err);
    }
  });

withCommon(program.command("config"))
  .description("Show the active configuration")
  .action((opts) => {
    try {
      console.log(describeConfig(overrides(opts)));
    } catch (err) {
      fail(err);
    }
  });

program.parseAsync();
