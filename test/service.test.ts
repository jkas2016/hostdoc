import { describe, it, expect } from "vitest";
import { launchdPlist, systemdUnit, LAUNCHD_LABEL } from "../src/lib/service.js";

const opts = { caddyBin: "/usr/local/bin/caddy", caddyfilePath: "/home/u/.config/hostdoc/Caddyfile" };

describe("systemdUnit", () => {
  const u = systemdUnit(opts);
  it("runs caddy with the config", () =>
    expect(u).toContain("ExecStart=/usr/local/bin/caddy run --config /home/u/.config/hostdoc/Caddyfile"));
  it("reloads on config change", () =>
    expect(u).toContain("ExecReload=/usr/local/bin/caddy reload --config /home/u/.config/hostdoc/Caddyfile --force"));
  it("binds privileged ports without full root", () =>
    expect(u).toContain("AmbientCapabilities=CAP_NET_BIND_SERVICE"));
  it("restarts on failure", () => expect(u).toContain("Restart=on-failure"));
  it("starts at boot", () => expect(u).toContain("WantedBy=multi-user.target"));
});

describe("launchdPlist", () => {
  const p = launchdPlist(opts);
  it("uses the hostdoc label", () =>
    expect(p).toContain(`<string>${LAUNCHD_LABEL}</string>`));
  it("passes caddy run --config as program arguments", () => {
    expect(p).toContain("<string>/usr/local/bin/caddy</string>");
    expect(p).toContain("<string>run</string>");
    expect(p).toContain("<string>--config</string>");
    expect(p).toContain("<string>/home/u/.config/hostdoc/Caddyfile</string>");
  });
  it("runs at load and stays alive (reboot/crash survival)", () => {
    expect(p).toContain("<key>RunAtLoad</key>");
    expect(p).toContain("<key>KeepAlive</key>");
  });
});
