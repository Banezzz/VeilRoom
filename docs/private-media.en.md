# Deploying one or more private media servers

[简体中文](private-media.md) · [Main guide](../README_EN.md)

These examples use fictional domains and documentation addresses. Repeat the gateway and private SFU pair for each independent node. Keep the actual inventory outside the checkout.

## Deployment choices

| MEDIA_PROVIDER | Controller | Media |
|---|---|---|
| Unset or `cloudflare` | Worker | Existing behavior. Without Realtime keys, direct calls only. |
| `direct` | Worker or default Docker | No managed credentials issued. |
| `self-hosted` | Worker or managed Node.js build | Only independent gateways. |
| `hybrid` | Worker | Prefer private gateways and allow metered Cloudflare fallback. |

The room owner still chooses direct, TURN, SFU or automatic. Each managed meeting uses one route. The standalone controller keeps seats in a single process. Do not distribute WebSockets across independent controller replicas.

## Network boundary

```text
Browser -- HTTPS / WSS -- room controller -- signed HTTPS -- public gateway
Browser -- WebRTC ----------------------------------------- public gateway
                                                             + coturn
                                                             + UDP relay -- encrypted overlay -- private SFU
```

- Provision an independent public IPv4 gateway and a private-only origin. Never point a public hostname, certificate, alternate address, API or co-hosted public service at the origin. A normal HTTP reverse proxy cannot carry all WebRTC UDP media.
- Set up an encrypted overlay and firewall before deploying. The origin binds only its private address. Permit only its own gateway over the overlay on TCP 8091 and UDP 51000–51127. Block Internet ingress and direct origin-to-user egress. Compose does not provision the overlay, external firewall or provider spending controls.
- The gateway needs HTTPS 443 for control, UDP and TCP 3478 for TURN, UDP 51000–51126 for forwarding and UDP 52000–52127 for relay allocations. Keep ports unchanged and test routing back through the public relay address. UDP 51127 is internal for probes. The host publishes control port 8090 on loopback only.
- Peers see the gateway IP and may infer its network. The gateway sees client connection metadata. Correct physical separation, DNS, network policy and routing are prerequisites. This architecture does not defeat global traffic analysis. Direct P2P still requires explicit IP consent.
- The werift SFU forwards encrypted RTP. Browsers retain per-track keys, rotation and wrong-key rejection. No recording or transcoding is configured. The gateway persists only policy and aggregate counters, not media, chats or session inventories. Check host swap, crash dumps, tunnel policies, proxy logs and provider metadata separately.

## 1. Prepare role-specific files on a trusted device

Use Node 22 and Linux Docker with Compose v2. Run commands from the repository root. Keep `inventory.json` in an owner-only directory outside the repository. Supply one to five entries, each using a distinct public gateway address, control URL and keys. Keep order stable during active calls.

```json
[
  {
    "control": "https://control.example.com",
    "ingress": "192.0.2.10",
    "overlay": "10.0.0.10"
  }
]
```

Use the gateway HTTPS origin without a trailing slash as `control`, its public IPv4 as `ingress`, and the private SFU tunnel IPv4 as `overlay`. Never put the origin's public address in these fields.

```bash
base=/secure/veilroom
node deploy/create-secrets.mjs "$base/new" "$base/inventory.json"
```

The tool refuses to overwrite directories and does not print secrets. Transfer only the contents of each role directory to a separate `/etc/veilroom` on the appropriate machine. Keep this parent directory owner-only (0700). Compose bind-mounts individual secret files read-only to unprivileged processes.

| Generated folder | Destination |
|---|---|
| `n1/origin/` | Private SFU only |
| `n1/edge/` | Independent ingress only |
| `control/` | Standalone controller or Worker secret manager |

A fresh run generates fresh keys. When adding a node, import only that new role pair and pool entry. Preserve existing node IDs and ticket keys. Do not commit private files, bake credentials into images, or include them in support material.

## 2. Start each media pair

Use the same source revision on both machines. Run the first command on the origin and the second on the gateway.

```bash
docker compose --env-file /etc/veilroom/node.env -f deploy/origin.yml up -d --build
```

```bash
docker compose --env-file /etc/veilroom/node.env -f deploy/edge.yml up -d --build
```

Configure the gateway site in the [Caddy example](../deploy/Caddyfile.example) with a valid certificate. Publish only the signed control endpoint. Disable logs containing headers or request bodies. Set `CAPACITY_MBPS`, `MAX_SESSIONS`, `LIMIT_GB` and `TURN_BPS` independently. The first three initialize new volumes. Use the dashboard for existing policy. TURN_BPS is the coturn capacity in bytes per second. This template uses authenticated TURN over TCP and UDP, without TURN TLS. Restrictive networks may need additional planning. Never allow anonymous relaying.

## 3. Connect one controller

**Workers.** Follow the [Worker guide](../README_EN.md#deployment). Use the project-local Wrangler and feed secret values via stdin. Start in an isolated environment.

```bash
d=/secure/veilroom/new/control
npx wrangler secret put MEDIA_NODES < "$d/pool"
npx wrangler secret put MEDIA_TICKET_KEY < "$d/tickets"
npx wrangler secret put CALL_USAGE_CODE < "$d/operator"
npx wrangler secret put CALL_ACCESS_CODE < "$d/calls"
```

Keep any existing operator and call codes instead of overwriting them. Set `MEDIA_PROVIDER=self-hosted` or `hybrid` as a deployment variable. Enable `CALL_HOST_ACCESS=public` only if public consumption is acceptable. Hybrid cloud fallback requires the Realtime credentials, read-only analytics and guard configuration from the main guide. New cloud issuance fails closed if the budget cannot be verified. Self-hosted mode does not require cloud media keys.

**Standalone controller.** Use an HTTPS reverse proxy, protect `/stats` and its descendants separately, and retain the independent operator password. Access policies do not travel with the code. The controller maps host loopback port 8080. Use the web stanza in the [Caddy example](../deploy/Caddyfile.example) and supply the exact browser origin without a path or trailing slash.

```bash
export PUBLIC_ORIGIN=https://room.example.com
docker compose --env-file /etc/veilroom/web.env -f deploy/standalone.yml up -d --build
```

The private pool file is a JSON array of opaque IDs, gateway control origins, public ingress IPv4 addresses, distinct signing keys and TURN/SFU capability flags. Public discovery returns capabilities only. Standalone builds do not claim GitHub main provenance.

## 4. Routing, budgets and recovery

- Exclude unhealthy, disabled, draining, over-capacity and exhausted nodes for new meetings. Score the rest by control probe latency, private UDP probe failures and jitter, egress utilization, load and usage, with weights 35/25/15/10/5/10. Divide by the operator weight. Lower scores win. No public node inventory or per-participant global latency probing is required.
- In hybrid mode, below 600, 750 and 800 GB of cloud egress, the best local score must exceed 45, 70 or 90 respectively for cloud preference, unless no private gateway is available. At 800 GB cloud is backup only. At 900 GB it is disabled. Lower operator limits take precedence. Pure Cloudflare mode retains its configured limits. In-flight traffic and analytics delay preclude a zero-bill guarantee.
- The operator sees opaque IDs, health and capacity. Adjust weight, admission bandwidth, session count, monthly guard and state. Zero disables only the local monthly threshold. Interface egress is estimated by UTC calendar month, includes overhead and can differ from billing. Sessions count SFU connections and unexpired TURN grants, not people.
- Drain prevents new meetings from selecting a node. Off blocks new issuance and retires affected meetings on health checks. Existing TURN credentials can remain usable until expiry. Bandwidth admission is not a hard network cap. Enforce hard limits at the provider or gateway.
- A confirmed cutoff or continuing outage retires the managed meeting while chat continues. Rejoin for a new route and media keys. Direct mode still requires consent. Never silently switch a running room.

## 5. Isolated verification and rollback

```bash
npm ci
npm test
bash scripts/verify-private-media.sh
```

The script builds disposable images, generates temporary credentials, and runs on internal Docker networks without public listeners. It checks operator access, drain and selection across two gateways, backup routing with a failed primary UDP forwarder, ten-person SFU, shaped TURN and SFU calls, shared audio and video, pause and teardown. The lab requires container netem support. Use no real credentials, meetings or media.

Before public rollout, check HTTPS, TURN hairpinning, external UDP reachability, failover, limits and route separation from independent networks. Check ICE, SDP, network responses, dashboard, errors and logs for origin identifiers. Stop rollout if a private boundary is missing or any origin address leaks. To roll back, drain nodes, wait for calls to end, restore the previous controller configuration and revision, then stop the dedicated components. Keep the counters volume.
