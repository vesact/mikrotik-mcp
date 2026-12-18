# Migrating from 3.x to 4.0

4.0 replaces the 64 single-purpose tools with 12 (13 with a KeePass vault). Every tool name changed. Nothing changed in configuration, credentials or transports.

What to update:

1. **Client permission rules.** Rules that name tools, such as `mcp__mikrotik__ros-command` in Claude Code settings, must use the new names (`mcp__mikrotik__run_command`).
2. **Prompts, skills and scripts** that name tools.
3. **Code that parses results.** List sections now return `{ total, truncated, items }` per device instead of a bare array, JSON is compact, and credential fields read `[REDACTED]`.
4. **Numeric arguments** are numbers now, not strings: `count`, `duration`, `packetSize`, `mbps`.
5. **Unknown arguments** are rejected instead of ignored.

## Tool mapping

| 3.x tool | 4.0 call |
|---|---|
| `device-list` | `list_devices` |
| `ros-command` | `run_command` |
| `setup-new-device` | `setup_device` |
| `log-get` | `get_logs` (now returns the newest entries, `limit` default 100) |
| `system-identity-get` | `get_system` `section: identity` |
| `system-clock-get` | `get_system` `section: clock` |
| `system-health-get` | `get_system` `section: health` |
| `system-routerboot-get` | `get_system` `section: routerboard` |
| `system-watchdog-get` | `get_system` `section: watchdog` |
| `system-packages-list` | `get_system` `section: packages` |
| `system-license-get` | `get_system` `section: license` |
| `system-history-get` | `get_system` `section: history` |
| `system-note-get` | `get_system` `section: note` |
| `system-lcd-get` | `get_system` `section: lcd` |
| `system-certificates-list` | `get_system` `section: certificates` |
| `system-users-list` | `get_system` `section: users` |
| `system-scheduler-list` | `get_system` `section: scheduler` |
| `system-scripts-list` | `get_system` `section: scripts` |
| `system-logging-list` | `get_system` `section: logging` |
| `system-ntp-get` | `get_system` `section: ntp` |
| `system-snmp-get` | `get_system` `section: snmp` |
| `files-list` | `get_system` `section: files` |
| `tools-netwatch-list` | `get_system` `section: netwatch` |
| _(new)_ | `get_system` `section: resource` (CPU, memory, uptime) |
| `interface-list`, `interface-stats` | `get_interfaces` `section: interfaces` (both returned the same data) |
| `interface-lists` | `get_interfaces` `section: list-members` |
| `bridge-list` | `get_interfaces` `section: bridges` |
| `bridge-ports` | `get_interfaces` `section: bridge-ports` |
| `bridge-vlans` | `get_interfaces` `section: bridge-vlans` |
| `bridge-hosts` | `get_interfaces` `section: bridge-hosts` |
| `ip-neighbors` | `get_interfaces` `section: neighbors` |
| `ip-address-list` | `get_ip` `section: addresses` |
| `ip-arp-list` | `get_ip` `section: arp` |
| `ip-routes-list` | `get_ip` `section: routes` |
| `ip-pool-list` | `get_ip` `section: pools` |
| `ip-settings-get` | `get_ip` `section: settings` |
| `ip-services-list` | `get_ip` `section: services` |
| `dhcp-client-list` | `get_ip` `section: dhcp-clients` |
| `dhcp-server-list` | `get_ip` `section: dhcp-servers` |
| `dhcp-server-leases` | `get_ip` `section: dhcp-leases` |
| `dhcp-server-networks` | `get_ip` `section: dhcp-networks` |
| `dns-get` | `get_ip` `section: dns` |
| `dns-static-list` | `get_ip` `section: dns-static` |
| `firewall-filter-list` | `get_firewall` `section: filter` |
| `firewall-nat-list` | `get_firewall` `section: nat` |
| `firewall-mangle-list` | `get_firewall` `section: mangle` |
| `firewall-address-list` | `get_firewall` `section: address-list` |
| `firewall-connections-list` | `get_firewall` `section: connections` |
| `ppp-profiles-list` | `get_ppp` `section: profiles` |
| `ppp-secrets-list` | `get_ppp` `section: secrets` |
| `ppp-active-list` | `get_ppp` `section: active` |
| `ppp-aaa-get` | `get_ppp` `section: aaa` |
| `radius-list` | `get_ppp` `section: radius` |
| `tools-ping` | `run_diagnostic` `test: ping` |
| `tools-traceroute` | `run_diagnostic` `test: traceroute` |
| `tools-bandwidth-test` | `run_diagnostic` `test: bandwidth-test` |
| `tools-torch` | `run_diagnostic` `test: torch` |
| `tools-packet-sniffer` | `run_diagnostic` `test: sniffer` |
| `tools-profile` | `run_diagnostic` `test: profile` |
| `tools-speed-test` | `run_diagnostic` `test: speed-test` |
| `tools-mac-scan` | `run_diagnostic` `test: mac-scan` |
| `tools-ip-scan` | `run_diagnostic` `test: ip-scan` |
| `tools-fetch` | `fetch_file` |
| `tools-wol` | `send_wol` |
| `tools-traffic-gen` | `generate_traffic` |

## Security fix included

From 1.0.0 to 3.0.1, `ppp-secrets-list` and `radius-list` said "passwords/secrets redacted", but the redaction only ran in the SSH output parsers, which the REST transport never calls. RouterOS returns PPP passwords in clear text over REST (checked on RouterOS 7.22.1 with the `admin` account), so those versions passed them to the model unredacted. RADIUS shared secrets took the same path. 3.0.2 fixed this in the REST transport; 4.0 keeps that fix and redacts again when it shapes every read result. If you used those tools before 3.0.2, rotate the PPP passwords and RADIUS secrets they returned: they are in your MCP client's logs.
