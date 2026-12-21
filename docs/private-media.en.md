# Deploying one or more private media servers

Start with [standard cluster setup](cluster.en.md) for 1–1,000 colocated nodes, control port 41443 by default, systemd, automatic measurements and approval. This guide covers manual setup, split origins and hybrid deployments with a separate inventory format.

[简体中文](private-media.md) · [Main guide](../README_EN.md)

These examples use fictional domains and documentation addresses. Each path may use a local or private SFU. Keep the actual inventory outside the checkout.

## 3.8 multi-instance forwarding and recovery

One meeting can distribute seats among independent SFU instances. The controller owns admission and release. Only encrypted media traverses bounded in-process queues. No new public port is needed. Set `SFU_WORKERS` to `auto` (default, CPU based) or 1–4. Compose caps the SFU at four cores and 2 GiB of memory without swap. Keep core dumps and swap disabled for native services.

Private SFU request windows are per runtime instance and calendar minute. Initial creation allows 40, standby 64, spare handshake replacement 16, planned moves 40, emergency handoffs 96 and repairs 64. Same-node TURN assistance for authenticated private SFU sessions has its own limit of 64 attempts per minute and three per active seat grant. Short grants allow another window on demand after 105 seconds. Failed attempts count. Ordinary TURN and hosted traffic cannot use this allowance. The server classifies signed grants. Each live seat is also bounded to six opening attempts per minute, each standby to four attempts and two concurrent sessions. Standby replacements require a confirmed retirement before readiness and cannot renew. Explicitly assisted standbys may request one same-node TURN credential before readiness under a separate limit of 32 per instance per minute. Initial probes and server-authorized gap retries have separate limits of 20 and 16 per minute. After one gap retry, dual-standby seats with just one remaining gap may receive a final single-route check under the same retry quota. Configured location limits, node capacity, monthly and egress controls still apply. TURN and Cloudflare billing guards are unchanged.

A stalled receiver checks publication progress over encrypted signaling before selectively resubscribing. Retiring one self-hosted session requires a live ticket, session token and matching owner. Run the [capacity tests](cluster.en.md#large-meeting-capacity-tests) before upgrading one idle gateway at a time, then roll out the controller and browser.

## Deployment choices

| MEDIA_PROVIDER | Controller | Media |
|---|---|---|
| Unset or `cloudflare` | Worker | Existing behavior. Without Realtime keys, direct calls only. |
| `direct` | Worker or default Docker | No managed credentials issued. |
| `self-hosted` | Worker or managed Node.js build | Only independent gateways. |
| `hybrid` | Worker | Prefer private gateways and allow metered Cloudflare fallback. |

The room owner still chooses direct, TURN, SFU or automatic. Each meeting uses one coordinated routing plan. The standalone controller keeps seats in a single process. Do not distribute WebSockets across independent controller replicas.

### Joining from restricted networks

A private video seat with fast failover enabled can use same-gateway TURN over TCP from the first connection, even before the final roster is known. The controller checks the selected node's signed health, release, metering and headroom. Both directions share one short credential. This choice applies per seat. Preparing spare nodes still requires unanimous consent. Disabling fast failover retains on-demand repair.

This preference requires at least 64 session slots and 64 reported TURN allocations, with gateway and forwarding load below 75%. After the first session opens, allow for its partner, one credential, two allocations and 3 Mbps. Projected sessions, allocations and bandwidth must fit within 75% of their limits. The gateway still checks actual admissions. A 16-person call can occupy 32 SFU sessions and 16 credential slots per fully assisted node, with up to 32 simultaneous physical allocations.

Otherwise the original private SFU path remains available. Initial ICE failure allows a bounded retry on the same gateway. Each relay request still requires an active seat and its session ownership token. This preference never commissions a Cloudflare Realtime path or switches to P2P. Verify that the gateway can relay to its own public candidate. Blocking both UDP and TCP 3478 may prevent calls.

For self-hosted SFU video calls with eight or more participants, automatic quality temporarily reduces the shared picture during a handoff or when the encoder lacks bandwidth. This helps receivers see updates sooner. Resolution increases again after consecutive stable samples with sufficient bandwidth. Text sharing still favors detail. Manual quality settings and the separate TCP standby threshold are unchanged.

For an isolated test, build the client, point `PLAYWRIGHT_MODULE` to a Playwright installation and `VEILROOM_TEST_POOL` to a private test inventory outside the checkout. Run `node scripts/verify-compatibility.mjs iPhone` with `VEILROOM_TEST_MODE=sfu` and `VEILROOM_TEST_TCP=1`. It uses synthetic devices and a relay-only guest. Repeat on hardware to check Safari focus zoom, the software keyboard, physical lenses and two-way audio.

## Local forwarding and browser probes

If every host may expose its public address, run a TURN service, a UDP gateway and a local SFU on each host. Media reaches the selected SFU over a same-host Docker network. A colocated host exposes its address. Use the separate deployment below when a machine must remain private.

Use step 1 to prepare an external inventory. The following values are fictional.

```json
[
  {"control":"https://one.example.com","ingress":"192.0.2.10","overlay":"local-sfu","probe":true},
  {"control":"https://two.example.com","ingress":"192.0.2.11","overlay":"local-sfu","probe":true}
]
```

Generate bundles as in step 1 and install only the corresponding edge folder on each local host. Use Linux, Docker Compose v2 and nftables. Skip the separate origin launch and run the following commands on each host. Configure the HTTPS proxy in step 2 and connect the controller in step 3. Keep 8091 and container networks private. Drain a path and back up its configuration and counters before changing it.

```bash
cfg=/etc/veilroom/node.env
first=deploy/edge.yml
second=deploy/local-sfu.yml
docker compose --env-file "$cfg" -f "$first" -f "$second" config --quiet
docker compose --env-file "$cfg" -f "$first" -f "$second" up -d --build
```

**Privacy and path selection**. Enable `probe: true` on every entry of a pool with at least two nodes. The pre-join checkbox allows opting out. Chat, direct calls and unauthorized seats send no probes. Use a unique ID, key, hostname and address per entry. Confirm probe support before enabling an expanded pool.

With fast failover enabled, a partial or entirely empty measurement can trigger one background retry. Initial probing still has a 4.2-second total deadline. The retry is spaced beyond the first batch and allows up to 4.2 seconds for data channels after the answers arrive. It targets missing routes and keeps prior sample times. Placement can wait one additional check for the second spare. A node without valid measurements from every seat cannot become a shared standby.

Each seat can request a rate-limited batch. The browser sends eight small messages per candidate over unordered WebRTC data channels with retransmission disabled. No media or chat content is used. Candidates see the connecting IP and browsers see public gateway addresses. Round-trip time, variation and unanswered samples estimate path quality. Real RTP loss under load and TURN forwarding performance may differ. Blocked or unsuccessful probes fall back to server scoring.

The group blends average and worst participant costs. Measured client paths contribute 65% and host telemetry 35%. Only eligible routes qualify. The controller tracks the actual roster without asking the host for a headcount. After a change, require at least two reports, a ten-second settling period, issued media resources and a 15-point improvement before switching the entire meeting. Wait at least 90 seconds after a move for another quality adjustment. Reserve the final two of five moves for failures. This can briefly interrupt media and rotates keys. Opting out preserves the common room path. Only temporary seat scores are retained. Raw samples are excluded from historical metrics. Cascading is optional and described below.

## Network boundary

```text
Browser -- HTTPS / WSS -- room controller -- signed HTTPS -- public gateway
Browser -- WebRTC ----------------------------------------- public gateway
                                                             + coturn
                                                             + UDP relay -- encrypted overlay -- private SFU
```

- Provision an independent public IPv4 gateway and a private-only origin. Never point a public hostname, certificate, alternate address, API or co-hosted public service at the origin. A normal HTTP reverse proxy cannot carry all WebRTC UDP media.
- Set up an encrypted overlay and firewall before deploying. The origin binds only its private address. Permit only its own gateway over the overlay on TCP 8091 and UDP 51000–51127. Block Internet ingress and direct origin-to-user egress. Compose does not provision the overlay, external firewall or provider spending controls.
- The gateway needs its configured HTTPS port for control (41443 for new installations, 443 for legacy URLs without a port), UDP and TCP 3478 for TURN, UDP 51000–51126 for forwarding and UDP 52000–52127 for relay allocations. Keep ports unchanged and test routing back through the public relay address. UDP 51127 is internal for probes. The host publishes control port 8090 on loopback only.
- Peers see the gateway IP and may infer its network. The gateway sees client connection metadata. Correct physical separation, DNS, network policy and routing are prerequisites. This architecture does not defeat global traffic analysis. Direct P2P still requires explicit IP consent.
- The werift SFU forwards encrypted RTP. Browsers retain per-track keys, rotation and wrong-key rejection. No recording or transcoding is configured. The gateway persists only policy and aggregate counters, not media, chats or session inventories. Check host swap, crash dumps, tunnel policies, proxy logs and provider metadata separately.

## 1. Prepare role-specific files on a trusted device

Use Node 22 and Linux Docker with Compose v2. Run commands from the repository root. Keep `inventory.json` in an owner-only directory outside the repository. This manual script uses the legacy array. For larger deployments see the [global directory](cluster.en.md). Supply one to ten entries, each using a distinct public gateway address, control URL and keys. Keep order stable during active calls.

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

The default TURN pool allows 6,000,000 bytes/s. The per-allocation cap is 300,000 bytes/s (about 2.4 Mbps), giving a nominal 20 reservations before other limits. A browser may gather several candidates per peer across interfaces and transports. High-bitrate video can reach the new cap sooner. Prefer SFU for larger groups. Monitor allocation errors (486) separately from credential leases and monthly transfer. Back up the configuration, drain one gateway at a time, verify zero active calls and relay allocations, restart only TURN and verify effective limits and relay operation.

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

See [fast failover and spare capacity](cluster.en.md#private-media-fast-failover) for Workers and standalone controllers. The following routing, health checks and budget protections still apply.

### Active paths and failover

Each path pairs a gateway with an SFU. Repeat steps 1–3 with different public IPv4 addresses, control origins and keys. Append the new unique entry to the same private pool, preserving the ticket secret, existing IDs and policies. Verify signed health, relay hairpin, UDP probes and actual selected ICE addresses. A single gateway remains a single point of failure.

- Each eligible path can accept meetings. Score control and private latency, loss, jitter, egress utilization, load and occupied sessions with weights 30/20/15/15/10/10. Divide by operator weight. A random meeting ID samples the weighted choices, favoring lower scores. The optional probes above add participant-side measurements.
- Path samples expire after 180 seconds. Without current samples, new meetings can still use server metrics. On bridge failure the controller ranks private gateways with room for the whole call, counting only active seats. Reserve two media sessions per SFU seat or one for TURN. Chat-only members do not consume a media seat.
- All participants follow the same plan. Drain excludes new meetings. Off, hard policy limits or two failed health checks trigger coordinated failover. Active browsers request checks about every eight seconds. Rotate the meeting ID, lease epochs and media keys, retaining the original expiry. Reuse capture tracks, mute state and active presentations when possible. A pause is possible. Suspended tabs or failed negotiations may require rejoining. Allow at most five moves per meeting. With no alternative, end managed calls and keep chat. Never fall back to direct without consent.
- Hybrid exhausts eligible local paths before considering cloud. Require verified usage and cap cloud issuance at the lowest of 900 GB, the configured ceiling and the operator limit. Self-hosted mode never issues cloud credentials. Existing TURN credentials can outlive a policy update. Analytics delays can cause overage.

### Admission and CPU protection

Set the admission limit per node in `/stats`. It checks the latest five-second egress sample (combined TURN and SFU media on colocated nodes). Existing streams can exceed the threshold. New installations still default to 100 Mbps. Keep site overrides local to each deployment. Save the current policy before changing capacity, preserving monthly limits, sessions, weight and maintenance state. Environment changes do not update an initialized volume.

The gateway and SFU independently sample host CPU, service CPU and Node.js event loop utilization every five seconds. Services read their own cgroup v2 usage and quota, including fractional quotas. Without an accessible finite quota they use process CPU time divided by available parallelism. The dashboard distinguishes the two sources. Gateway CPU excludes a separate coturn process. TURN allocation, bandwidth and credential limits still apply.

- Each service takes the highest of the three measurements. Three consecutive samples at or above 90% pause admissions. Two consecutive samples at or below 75% restore them. Samples older than 15 seconds block admissions on the affected path. Dashboard polling never advances these counters.
- A busy gateway affects both paths. A busy SFU alone still allows TURN credentials. New Workers fall back to the legacy load field on old gateways. During a mixed rollout an old Worker may still use a single guard for both paths.
- Brief spikes affect route scoring. CPU protection alone does not revoke credentials or force existing calls to move. New credentials and sessions remain subject to admission checks. Monthly limits, manual shutdown and failover rules remain independent. Only aggregate measurements reach the dashboard. Process names, paths and command lines are excluded.

### Measurement and privacy

Use separate operator authentication for `/stats`. Compare live meetings and delivered site egress for TURN and SFU by provider. Direct calls count starts and completed duration only. Account usage governs the cloud guard. Site totals filter by configured app and key. Savings estimate incremental overage avoided at current account usage, excluding hosting. Missing intervals cannot be backfilled.

The Compose meter needs Linux nftables and NET_ADMIN in the gateway namespace only. Its dedicated table records counters without packet logs, payloads or addresses. `deploy/meter.sh` counts public delivery on TURN 3478 and SFU 51000–51126 with transport overhead. Infrastructure counters include internal hops and tunnel overhead. Never add these to delivered traffic. The default interface is eth0. Set `MEDIA_INTERFACE` consistently on affected services. Missing counters imply partial coverage.

Configure UTC calendar month limits per gateway and separate SFU. Zero means unlimited. Drain an origin independently of TURN. Admission limits cannot replace hard provider controls. The gateway volume holds policy, monthly totals, 24 hourly buckets and up to 32 daily buckets. Availability covers sampled intervals. The Worker stores aggregate daily direct-call statistics and hourly switch reasons for about one month. Ephemeral liveness tokens expire and are never written to the aggregate store. Standalone activity resets on restart.

Only co-locate when the host address may be public. Use separate namespaces or bind public forwarding, loopback probes and private SFU ports to distinct addresses. Set `MEDIA_COLOCATED=1` with working media counters for a single host row. Private origins that require address isolation need separate gateways.

## 5. Isolated verification and rollback

The roster test verifies four callers, two late arrivals and all six moving together during a presentation. Rotated seats use a separate 30-second recovery burst while retaining operator limits, cloud guards, original expiry and session caps.

```bash
npm ci
npm test
bash scripts/verify-private-media.sh
```

The script builds disposable images, generates temporary credentials, and runs on internal Docker networks without public listeners. It checks operator access, drain and selection across two gateways, backup routing with a failed primary UDP forwarder, ten-person SFU, shaped TURN and SFU calls, shared audio and video, pause and teardown. The lab requires container netem support. Use no real credentials, meetings or media.

Before public rollout, check HTTPS, TURN hairpinning, external UDP reachability, failover, limits and route separation from independent networks. Check ICE, SDP, network responses, dashboard, errors and logs for origin identifiers. Stop rollout if a private boundary is missing or any origin address leaks. To roll back, drain nodes, wait for calls to end, restore the previous controller configuration and revision, then stop the dedicated components. Keep the counters volume.

## Cascading and planned handover

No participant estimate is required. Single-node service is the default. To enable regional forwarding, set measured round-trip times for pairs of private operator entries. IDs follow inventory order. The values below are examples.

```json
[
 {"control":"https://one.example.com","ingress":"192.0.2.10","overlay":"local-sfu","probe":true,"links":{"n2":130,"n3":190}},
 {"control":"https://two.example.com","ingress":"192.0.2.11","overlay":"local-sfu","probe":true,"links":{"n1":130,"n3":160}},
 {"control":"https://three.example.com","ingress":"192.0.2.12","overlay":"local-sfu","probe":true,"links":{"n1":190,"n2":160}}
]
```

Upgrade all gateways and origins first. Add reciprocal `links` to the existing private pool without replacing any key. Allow egress to the approved HTTPS control endpoints and their DNS resolvers. The proxy for `POST /v1/control` must support long streaming responses with no body logging, caching or response buffering. Keep authentication and body limits. Never enable `MEDIA_LAB` in production. Refresh link measurements when paths change. Drain existing cascades before removing the matrix.

The controller compares average and worst estimated pair delays, including an inter-node overhead allowance. Require at least three participants, recent measurements for active seats, reciprocal link estimates and enough capacity. Stay on a single path without sufficient benefit (15 ms). Enabled probes can repeat periodically or after sustained degradation. Client measurements never confer media permissions.

Each authorized remote subscription is signed once for a meeting, publisher, session and track. Destination SFUs share one incoming stream per publication. Only encrypted RTP crosses the HTTPS streaming link. Workers carry signaling only. Bridge bytes appear separately. Congestion can delay reliable transport. A failed bridge triggers single-node recovery. Cloud and local media are never mixed within one plan.

Compatible local SFUs retain the current media while preparing replacement connections and new encryption contexts. All active seats must confirm readiness. A timeout, change of roster or failed preparation cancels the pending generation. Hard failures, legacy clients or TURN may still require reconnection. Leave spare resources for temporary parallel connections. Active seats request renewal at about 46 minutes.

With a compatible browser, controller and private gateway, TURN admission lasts up to 120 seconds. Existing allocations can refresh. Clients fetch another grant on demand for a new connection or ICE restart. Active seats retain capacity. After signed departure, an expired grant frees its reservation immediately. A usable grant stays counted until expiry and the next gateway sweep, normally within about 126 seconds. Actual coturn allocations have independent timeouts and quotas. Older deployments and missed release notifications can retain reservations until the original ticket expires. Expired, revoked or over-budget seats cannot extend authorization.

## Operator checks and privacy

After changing runtime files, run `node scripts/check-media-release.mjs --write` and commit the digest with its source. CI checks the runtime modules, shared signing code, package manifest and lockfile. Startup digests arrive in authenticated, challenge-bound health responses. The public endpoint exposes only the expected digest, counts and time, cached for up to 30 seconds. This is self-reporting, not hardware attestation. It cannot verify host behavior, base images, installed dependency contents or a hosted provider.

The operator panel forecasts month-end use from the last week and recent hours and identifies incomplete samples. It reports active bridges, maintenance, anomalies and version mismatches. Browser notifications require permission and an open authenticated dashboard. Throttling or suspension can delay notifications. Review host swap, crash dumps and upstream proxy settings separately. Use `node scripts/audit-privacy.mjs --docker` with container names to check running Docker logging and core limits. The application cannot ensure that browsers or third parties never write data to disk.

```bash
node scripts/check-media-release.mjs
node scripts/audit-privacy.mjs
bash scripts/verify-private-media.sh --layers
bash scripts/verify-private-media.sh --recover
bash scripts/verify-private-media.sh --cascade
bash scripts/verify-private-media.sh --capacity
bash scripts/verify-private-media.sh --maintenance
bash scripts/verify-private-media.sh --soak
```

The real-time soak takes about 57 minutes. Provide an independent Playwright installation via `PLAYWRIGHT_MODULE` and run `node scripts/verify-compatibility.mjs` after building from a clean checkout. Use isolated synthetic media. Optional `VEILROOM_TEST_POOL` selects a private test pool and `VEILROOM_TEST_MODE` selects relay or sfu. Device emulation does not cover physical equipment.

**Rolling upgrades.** Back up images, configuration and the counters volume first. Provide a private executable that updates only the host selected by `MEDIA_NODE_ID` while preserving its counters and maintenance state.

```bash
pool=/secure/veilroom/current/control/pool
task=/secure/veilroom/update-one
node deploy/roll-media.mjs "$pool" n1 -- "$task"
```

Require an authenticated target and a healthy spare. The operator tool drains new admissions, requests SFU evacuation, waits for existing sessions, bridge streams and TURN grants to clear, runs one upgrade and verifies health, counters and release before restoring policy. Never roll the entire pool in parallel. On failure keep the target drained, restore the previous image and configuration and verify with the corresponding release. Legacy nodes without signed health responses must be drained and independently verified empty before the first upgrade.

## Lease renewal and health indicators

Self-hosted TURN renewal checks gateway TURN availability, maintenance and budget. Disabling an independent SFU origin does not prevent healthy TURN renewal. SFU sessions still need origin confirmation. When the last media track is withdrawn, retain the idle connection but remove old publications and subscriptions. New publications rotate keys. Leaving the call releases connections. Session and credential limits still apply.

Health warnings cover configured services only. Compare the active path and candidates using measurements from the same participants. Missing baseline measurements must not trigger optimization. Confirmed failures use separate handover logic. Sum independent P2P or TURN uploads, and count SFU publisher traffic once.
