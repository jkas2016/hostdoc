import type { Config } from "./config.js";

// External echo services that return the caller's public IP as plain text.
const ECHO_SERVICES = ["https://api.ipify.org", "https://icanhazip.com"];

/** Detect this machine's public IP via an external echo service. */
export async function detectPublicIp(): Promise<string> {
  for (const url of ECHO_SERVICES) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const ip = (await res.text()).trim();
      if (ip) return ip;
    } catch {
      // try the next service
    }
  }
  throw new Error(
    "Could not detect a public IP from the echo services. Set --host / HOSTDOC_HOST (DDNS, domain, or static IP) explicitly.",
  );
}

/**
 * Resolve the effective host for self-hosted mode exactly once, before building
 * URLs. If a host is configured it is used as-is; otherwise the public IP is
 * detected and the user is warned that the link may break if the IP changes.
 * No-op for cloud modes.
 */
export async function ensureHost(cfg: Config): Promise<Config> {
  if (cfg.mode !== "self-hosted" || cfg.host) return cfg;
  const ip = await detectPublicIp();
  console.warn(
    `Warning: no host configured; using detected public IP ${ip}. ` +
      "If your IP changes (dynamic ISP), published links will break. " +
      "Set --host (DDNS/domain/static IP) for stable links.",
  );
  return { ...cfg, host: ip, scheme: cfg.scheme ?? "http" };
}
