export const LAUNCHD_LABEL = "com.hostdoc.caddy";
export const SYSTEMD_UNIT = "hostdoc-caddy";
export const WINSW_ID = "hostdoc-caddy";

export interface ServiceOpts {
  caddyBin: string;
  caddyfilePath: string;
}

/**
 * systemd unit. Directives verified against Caddy's official
 * caddyserver/dist/init/caddy.service; parameterized to our downloaded binary
 * and hostdoc Caddyfile. User/Group are omitted (runs as root) to avoid
 * cross-distro `useradd`; CAP_NET_BIND_SERVICE is kept for defense.
 */
export function systemdUnit(opts: ServiceOpts): string {
  return (
    [
      "[Unit]",
      "Description=hostdoc Caddy web server",
      "Documentation=https://caddyserver.com/docs/",
      "After=network.target network-online.target",
      "Requires=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `ExecStart=${opts.caddyBin} run --config ${opts.caddyfilePath}`,
      `ExecReload=${opts.caddyBin} reload --config ${opts.caddyfilePath} --force`,
      "Restart=on-failure",
      "TimeoutStopSec=5s",
      "AmbientCapabilities=CAP_NET_BIND_SERVICE",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
    ].join("\n") + "\n"
  );
}

/** macOS LaunchDaemon plist: run caddy at load, keep alive across crash/reboot. */
export function launchdPlist(opts: ServiceOpts): string {
  return (
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      `  <string>${LAUNCHD_LABEL}</string>`,
      "  <key>ProgramArguments</key>",
      "  <array>",
      `    <string>${opts.caddyBin}</string>`,
      "    <string>run</string>",
      "    <string>--config</string>",
      `    <string>${opts.caddyfilePath}</string>`,
      "  </array>",
      "  <key>RunAtLoad</key>",
      "  <true/>",
      "  <key>KeepAlive</key>",
      "  <true/>",
      "  <key>StandardOutPath</key>",
      "  <string>/var/log/hostdoc-caddy.log</string>",
      "  <key>StandardErrorPath</key>",
      "  <string>/var/log/hostdoc-caddy.log</string>",
      "</dict>",
      "</plist>",
    ].join("\n") + "\n"
  );
}

/**
 * WinSW service definition (caddy-service.xml). Structure per Caddy's official
 * Windows service docs (caddyserver.com/docs/running). Absolute <executable> so
 * a PATH-reused caddy also works; --config points at the hostdoc Caddyfile
 * (parity with the launchd/systemd generators).
 */
export function winswXml(opts: ServiceOpts): string {
  return (
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<service>",
      `  <id>${WINSW_ID}</id>`,
      "  <name>hostdoc Caddy web server</name>",
      "  <description>hostdoc Caddy web server (https://caddyserver.com/)</description>",
      `  <executable>${opts.caddyBin}</executable>`,
      `  <arguments>run --config ${opts.caddyfilePath}</arguments>`,
      '  <log mode="roll-by-time">',
      "    <pattern>yyyy-MM-dd</pattern>",
      "  </log>",
      "</service>",
    ].join("\n") + "\n"
  );
}
