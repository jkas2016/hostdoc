import { resolveConfig, type Overrides } from "../lib/config.js";

export function describeConfig(flags: Overrides): string {
  const cfg = resolveConfig(flags);
  if (cfg.mode === "self-hosted") {
    return [
      `mode: ${cfg.mode}`,
      `serveRoot: ${cfg.serveRoot}`,
      `host: ${cfg.host ?? "(auto-detect public IP)"}`,
      `port: ${cfg.port ?? "(default)"}`,
      `scheme: ${cfg.scheme ?? "http"}`,
    ].join("\n");
  }
  const lines = [
    `mode: ${cfg.mode}`,
    `bucket: ${cfg.bucket}`,
    `region: ${cfg.region}`,
  ];
  if (cfg.mode === "s3-website") lines.push(`websiteEndpoint: ${cfg.websiteEndpoint}`);
  else lines.push(`domain: ${cfg.domain}`, `distributionId: ${cfg.distributionId}`);
  return lines.join("\n");
}
