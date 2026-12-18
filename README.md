# mikrotik-mcp

[![CI](https://github.com/vesact/mikrotik-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/vesact/mikrotik-mcp/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/ghcr.io-vesact%2Fmikrotik--mcp-blue?logo=docker)](https://github.com/vesact/mikrotik-mcp/pkgs/container/mikrotik-mcp)

An [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server for managing fleets of [MikroTik RouterOS](https://mikrotik.com/software) devices from AI assistants such as Claude.

It exposes **22 tools** (23 with a KeePass vault) covering system administration, interfaces, bridging, IP, firewall, DHCP/DNS, PPP, routing, VPN, wireless, IPv6, queues, logs and diagnostics, plus a generic reader for any other RouterOS menu — all executed over the RouterOS **REST API**, with SSH reserved for free-form `run_command` execution. Device credentials are never passed through the model: they are resolved at runtime from a **KeePass vault**, environment variables, or a JSON inventory file.

## Highlights

- **Fleet-aware by design** — every tool accepts a `target` of a single device ID, a comma-separated list (`R1,R2,R3`), or `all`. Commands fan out in parallel and return per-device results; one unreachable device never fails the batch.
- **REST-first transport** — structured JSON from the RouterOS REST API (RouterOS v7.1+), no brittle terminal scraping. SSH is used only for the `run_command` escape hatch.
- **Pluggable credential sources** — devices come from a KeePass `.kdbx` vault group, from environment variables, or from a JSON file. The LLM only ever sees device IDs, never passwords.
- **Small, typed tool surface** — one read tool per area with a `section` argument, strict input schemas that reject unknown arguments, MCP annotations on every tool, server instructions, and capped, compact output. The whole tool list costs about 4k tokens.
- **Enforced read-only mode** — `READ_ONLY=true` (or `?read_only=true` on an HTTP session) registers only the 14 tools annotated read-only, at the protocol level. Ideal for monitoring-only agent access. Approval of individual write calls is left to the MCP client, which is where it can actually be enforced (see [Write operations and approval](#write-operations-and-approval)).
- **Two MCP transports** — `stdio` for local clients (Claude Desktop, Claude Code) and Streamable HTTP (with legacy SSE fallback) for a shared team server.

## Tool overview

| Tool | What it does | Annotations |
|---|---|---|
| `list_devices` | Managed device IDs, hosts and notes (never passwords) | read-only |
| `get_system` | `section`: identity, resource, resource-cpu, clock, health, routerboard, routerboard-settings, device-mode, watchdog, packages, package-update, license, history, note, lcd, leds, certificates, users, user-groups, users-active, ssh-keys, scheduler, scripts, script-jobs, logging, logging-actions, ntp, ntp-server, snmp, snmp-communities, files, disks, netwatch, containers | read-only |
| `get_interfaces` | `section`: interfaces, lists, list-members, ethernet, switch-ports, vlans, bonding, bridges, bridge-ports, bridge-vlans, bridge-hosts, bridge-filters, gre, eoip, ipip, vxlan, vrrp, macvlan, internet-detection, neighbors | read-only |
| `get_ip` | `section`: addresses, arp, routes, pools, pool-used, settings, services, dhcp-clients, dhcp-servers, dhcp-leases, dhcp-networks, dhcp-options, dhcp-relays, dns, dns-static, dns-forwarders, dns-cache, cloud, upnp, ssh, traffic-flow, proxy, socks, hotspots, hotspot-active, hotspot-users, vrfs | read-only |
| `get_firewall` | `section`: filter, nat, mangle, raw, address-list, connections, connection-tracking, layer7-protocols, service-ports | read-only |
| `get_ppp` | `section`: profiles, secrets, active, aaa, radius | read-only |
| `get_routing` | `section`: all-routes, tables, rules, filter-rules, ospf-instances, ospf-areas, ospf-interfaces, ospf-interface-templates, ospf-neighbors, ospf-lsa, bgp-connections, bgp-sessions, bgp-templates, bgp-advertisements, bfd-sessions, rpki | read-only |
| `get_vpn` | `section`: wireguard, wireguard-peers, ipsec-peers, ipsec-identities, ipsec-policies, ipsec-proposals, ipsec-profiles, ipsec-active-peers, ipsec-installed-sa, l2tp-server, sstp-server, ovpn-server, pptp-server, pppoe-servers, l2tp-clients, sstp-clients, ovpn-clients, pptp-clients, pppoe-clients | read-only |
| `get_wireless` | `section`: wifi, wifi-registrations, wifi-configurations, wifi-security, wifi-channels, wifi-access-list, wifi-radios, capsman, capsman-remote-caps, capsman-provisioning, legacy-wireless, legacy-wireless-registrations, legacy-wireless-security-profiles | read-only |
| `get_ipv6` | `section`: addresses, routes, neighbors, settings, nd, nd-prefixes, pools, dhcp-clients, dhcp-servers, dhcp-bindings, firewall-filter, firewall-nat, firewall-mangle, firewall-raw, firewall-address-list, firewall-connections | read-only |
| `get_queues` | `section`: simple, tree, types, interface-queues | read-only |
| `get_logs` | Newest log entries, optional `topics` filter | read-only |
| `get_menu` | Any RouterOS menu by path (e.g. `/mpls/ldp`), optionally filtered on the device with `where` (field=value, all must match): use it for big tables such as a full BGP table. REST `GET` and `print` only read, so it cannot run a command | read-only |
| `run_diagnostic` | `test`: ping, traceroute, bandwidth-test, torch, sniffer, profile, speed-test, mac-scan, ip-scan (50 s cap) | network action |
| `send_wol` | Wake-on-LAN packet | network action |
| `generate_traffic` | Traffic generator on an interface | network action |
| `preview_change` | What `apply_change` would do: the current record and the equivalent CLI command. Changes nothing | read-only |
| `apply_change` | Add, set, remove, enable or disable a record on any menu, then read it back. `rollbackMinutes` schedules an undo on the router first; confirm by removing the returned scheduler | destructive |
| `export_config` | The configuration, or one menu, as RouterOS script, secrets hidden (over SSH) | read-only |
| `monitor_live` | One sample now: `kind` traffic (per interface), ethernet (link, rate, duplex), poe, resource (CPU per core, memory) | read-only |
| `fetch_file` | Download a URL onto the device | destructive |
| `run_command` | Any RouterOS CLI command, verbatim, over SSH | destructive |
| `setup_device` | Bootstrap a fresh CHR VM and store its password (KeePass only) | destructive |

Read output is shaped before it reaches the model: list sections return `{ total, truncated, items }` capped at `limit` rows per device (default 100, max 1000), credential fields (`password`, `secret`, pre-shared keys) are replaced by `[REDACTED]`, internal REST fields other than `.id` are dropped, and `run_command` output is cut at 20,000 characters per device.

Redaction works on field names: every credential-like field found on RouterOS 7.22.1, plus per-menu rules (WireGuard keys, IPsec SA keys, SNMP communities, container environment values, legacy wireless keys). Free-text fields are returned as they are: a password typed into a script's `source`, a scheduler's `on-event` or a comment is not detected.

Upgrading from 3.x: every tool was renamed or merged. See [docs/migration-v4.md](docs/migration-v4.md).

## Quick start

### 1. Tell the server about your devices

Pick one credential source. The server infers it from the variables you set, or you can name it with `CREDENTIAL_PROVIDER=keepass|env|file`.

**Trying it on one router: environment variables.** No file needed:

```bash
docker run -d -p 8000:8000 \
  -e DEVICE_HOST=192.0.2.1 -e DEVICE_PASSWORD='…' \
  ghcr.io/vesact/mikrotik-mcp:latest
```

`DEVICE_USER` defaults to `admin` and `DEVICE_ID` to the host. For a few devices, set `DEVICES` to a JSON array instead, in the same format as the file below.

**An inventory rendered by a secret injector: a JSON file.** Point `DEVICES_FILE` at it:

```json
[
  { "id": "router-01", "host": "192.0.2.1", "password": "…" },
  { "id": "router-02", "host": "192.0.2.2", "user": "ops", "password": "…", "notes": "rack 4" }
]
```

The file is re-read on every tool call, so edits apply without a restart.

Both of these are read-only, so `setup_device` is not exposed with them: there would be nowhere to store the password it generates.

**A team fleet: a KeePass vault.** Create a vault (e.g. `config/vault.kdbx`) with one entry per device inside a group (default: `mikrotik`):

- **Title** → device ID (how you'll refer to the device in prompts)
- **Username / Password** → RouterOS credentials
- **URL** → device hostname or IP

The server re-reads the vault on every tool call, so entries you add or edit by hand are picked up without a restart. `setup_device` writes to it, which needs three things:

- **Mount the directory, read-write.** The server saves to a temp file in the same directory and renames it over the vault, so a reader never sees a half-written file. Mounting the vault file on its own still works, but the save then happens in place.
- **Don't leave a desktop KeePass with stale contents open.** Before saving, the server checks that nobody changed the file since it read it, and re-applies its entry on top if they did. A desktop client works the other way: it keeps its own copy in memory, and if it saves without reloading, it erases the entries the server added. Close it during setup, or make sure it reloads the file when it changes on disk before you save.
- **Edit the same file the container mounts.** If you edit a copy synced by Nextcloud, Syncthing or similar, you end up with two vaults that drift apart.

If the vault can't be written, `setup_device` resets the device's admin password back to empty and reports a recoverable failure, so you can fix the mount and run it again.

### 2. Run with Docker (shared HTTP server)

With a KeePass vault, using the prebuilt image:

```bash
docker run -d -p 8000:8000 \
  -v ./config:/config \
  -e KEEPASS_PASSWORD='…' \
  ghcr.io/vesact/mikrotik-mcp:latest   # serves MCP on http://localhost:8000/mcp
```

Or build from source:

```bash
cp .env.example .env        # set KEEPASS_PASSWORD at minimum
docker compose up -d
```

### 3. Or run locally over stdio (Claude Desktop / Claude Code)

```bash
npm ci && npm run build
```

```json
{
  "mcpServers": {
    "mikrotik": {
      "command": "node",
      "args": ["/path/to/mikrotik-mcp/dist/index.js"],
      "env": {
        "KEEPASS_PATH": "/path/to/vault.kdbx",
        "KEEPASS_PASSWORD": "…"
      }
    }
  }
}
```

Then ask things like:

> "What's the RouterOS version across the whole fleet?"
> "Show DHCP leases on router-01."
> "Add a firewall filter on R1,R2."

## Configuration

All configuration is via environment variables (see [`.env.example`](.env.example)):

| Variable | Default | Purpose |
|---|---|---|
| `CREDENTIAL_PROVIDER` | _(inferred)_ | `keepass`, `env` or `file`. Inferred from the variables below; required only when several sources are configured |
| `KEEPASS_PASSWORD` | — | Master password of the KeePass vault (selects `keepass`) |
| `KEEPASS_PATH` | `/config/keepass.kdbx` | Path to the `.kdbx` vault file |
| `KEEPASS_GROUP` | `mikrotik` | Vault group to enumerate devices from |
| `DEVICE_HOST` / `DEVICE_PASSWORD` | — | Single device (selects `env`) |
| `DEVICE_USER` / `DEVICE_ID` / `DEVICE_NOTES` | `admin` / the host / — | Optional fields of that device |
| `DEVICES` | — | JSON array of devices (selects `env`) |
| `DEVICES_FILE` | — | Path to a JSON array of devices (selects `file`) |
| `ROUTEROS_REST_PORT` | `443` | REST API port on target devices |
| `ROUTEROS_REST_SCHEME` | `https` | `https` or `http` |
| `ROUTEROS_TIMEOUT_MS` | `10000` | REST request timeout |
| `SSH_TIMEOUT_MS` | `10000` | Per-command SSH timeout (`run_command`) |
| `ROUTEROS_SETUP_PORT` | `80` (unchanged) | Target `www` port when bootstrapping via `setup_device` |
| `MCP_TRANSPORT` | `stdio` (`http` in the Docker image) | MCP transport |
| `MCP_HTTP_PORT` | `3000` (`8000` in the Docker image) | HTTP listen port |
| `MCP_HOST` | `0.0.0.0` | HTTP bind address |
| `MCP_MAX_BODY_BYTES` | `1048576` (1 MiB) | Largest HTTP request body accepted; bigger ones get `413` |
| `MCP_BODY_TIMEOUT_MS` | `30000` | Time allowed to receive a request body; slower ones get `408` |
| `MCP_ALLOWED_HOSTS` | _(unset)_ | Comma-separated `host:port` allow-list for the `Host` header (DNS-rebinding protection) |
| `MCP_ALLOWED_ORIGINS` | _(unset)_ | Comma-separated allow-list for the `Origin` header |
| `READ_ONLY` | `false` | Expose only the tools annotated read-only |
| `ROUTEROS_MAX_RESPONSE_BYTES` | `33554432` (32 MiB) | Largest REST response accepted; bigger ones fail with a hint to filter with `get_menu` `where` |
| `TRACE_FILE` | _(unset)_ | Append every tool call and agent feedback to this JSON-lines file; adds `intent` and `send_feedback` (see [Learning from usage](#learning-from-usage)) |

When either `MCP_ALLOWED_HOSTS` or `MCP_ALLOWED_ORIGINS` is set, the HTTP transports reject requests whose `Host`/`Origin` headers are not on the list. Leaving both unset disables the check and the server logs a warning at startup — the HTTP endpoint itself has no authentication, so see [SECURITY.md](SECURITY.md) before exposing it.

### Read-only mode

With `READ_ONLY=true` (also accepts `1`/`yes`/`on`), the server registers only the 14 tools annotated `readOnlyHint: true`: `list_devices`, the ten `get_*` tools, `get_logs`, `get_menu` and `preview_change`. `run_command`, `setup_device`, `fetch_file` and the network-action tools are never registered: they change state or make the device send traffic. The rule follows the annotations, and a tool without them is withheld, so a tool added later stays out until it is classified.

Over HTTP, a client can also narrow its own session by connecting to `/mcp?read_only=true` (or `/sse?read_only=true`). This only narrows: it cannot lift `READ_ONLY=true`. It is a scope, not access control: the HTTP endpoint has no authentication, so anyone who can reach it can connect without the parameter.

### Write operations and approval

The server does not implement its own confirmation step for writes. Write tools execute on the first call, and `run_command` in particular runs whatever it is given, verbatim, on every device matched by `target`.

Approving individual calls is the MCP client's job — it is the layer that can actually enforce a decision and scope it per agent:

- **Claude Code** — permission modes plus `allow`/`ask`/`deny` rules, e.g. `"deny": ["mcp__mikrotik__run_command"]` (or `"allow"` the `get_*` tools and `"ask"` for the rest) or an `ask` rule for the whole server, in `.claude/settings.json`.
- **Claude Desktop** and other hosts — per-tool approval prompts, kept enabled for this server.

Every tool carries MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so clients can classify tools without parsing descriptions. `apply_change`, `run_command`, `fetch_file` and `setup_device` are marked destructive. Because `preview_change` is read-only and `apply_change` is not, a client can allow previews without asking and ask before every apply.

Two server-side controls remain, because they are enforcement rather than instruction:

- `READ_ONLY=true` — the tools are never registered, so no client configuration can invoke them.
- The RouterOS credentials in the vault — a device account with restricted permissions bounds what any approved command can do.


### Changes that undo themselves

`apply_change` with `rollbackMinutes: N` first creates a RouterOS scheduler that undoes the change after N minutes, then makes the change. If the change cuts the server off from the router, for example with a firewall rule, the router still undoes it on its own. To keep the change, remove the scheduler the result names (`rollback.confirm` holds the exact `apply_change` arguments). If the change itself fails, the scheduler is removed at once.

- `set`, `enable`, `disable`: the scheduler restores the previous values.
- `add`: the new record's comment gets a marker (`mcp:mcp-rollback-…`), and the scheduler removes the records that carry it. The marker stays after you confirm.
- `remove` and changes to secret fields can't be rolled back: a removed record can't be recreated faithfully, and the old secret is never read. RouterOS also writes scheduler scripts to its log.

## Learning from usage

Set `TRACE_FILE=/path/traces.jsonl` to see how agents actually use the server and where it lets them down. With it set:

- every tool gains an optional `intent` argument, and the server instructions ask the agent to say in one sentence why it makes each call;
- a `send_feedback` tool lets the agent report a tool that failed, returned something wrong or confusing, or one it needed and did not find. It changes nothing on any device, so read-only mode keeps it;
- every `tools/call` is appended to the file as one JSON line, with its intent, arguments, per-device outcome, duration and size. Calls the server rejects before running them (unknown tool name, invalid argument) are logged too: they show where the tool surface misleads agents.

The file holds no device data: results are reduced to counts and error messages, and argument names that look like credentials are redacted. It does hold intents, targets and `run_command` command lines, so treat it like a server log. Nothing is sent anywhere; the file stays where you put it (in Docker, on a mounted volume).

To turn the file into a list of what to fix, most frequent first:

```bash
npm run trace:report -- /path/traces.jsonl --since 7d
```

The report groups failures by tool and error shape with the intents behind them, lists tool names agents guessed that do not exist, the arguments they had to correct, every piece of feedback, and per-tool failure, truncation and latency figures. It is plain Markdown with no device data, so you can hand it to a model and ask for fixes.

## Requirements

- Node.js ≥ 26.15.1 (or Docker)
- RouterOS v7.1+ with the REST API enabled (`www-ssl` or `www` service) on managed devices
- SSH enabled on devices only if you use `run_command`, `export_config` or `setup_device`

## Development

```bash
npm ci
npm run build          # TypeScript → dist/
npm test               # unit tests (Vitest, no hardware needed)
npm run check          # lint + format check (Biome)
npm run check:fix      # apply Biome's fixes and formatting
npm run test:integration   # integration tests against real hardware (see .env.test.example)
```

Unit tests run against fixtures, including a committed test vault (`tests/fixtures/test-vault.kdbx`, password `test-password-123` — fake credentials only). Integration tests require a reachable RouterOS device and are configured via `.env.test`.

## Architecture

```
MCP client (Claude, …)
   │  stdio / Streamable HTTP
   ▼
mikrotik-mcp server ──► credential provider: KeePass vault | env vars | JSON file
   │                       (device inventory + credentials)
   │
   │  fan-out: target = "R1" | "R1,R2" | "all"   (parallel, per-device results)
   ▼
RouterOS REST API (all tools)  /  SSH (run_command only)
```

The full architecture document lives in [docs/architecture.md](docs/architecture.md), and the original product requirements in [docs/prd.md](docs/prd.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: see [SECURITY.md](SECURITY.md).

## License

Licensed under the [Apache License 2.0](LICENSE).

Copyright 2026 [Actemium Schweiz AG](https://www.actemium.ch/) — a [VINCI Energies](https://www.vinci-energies.com/) company.

MikroTik and RouterOS are trademarks of Mikrotīkls SIA. This project is not affiliated with or endorsed by MikroTik.
