# Global media clusters and legacy imports

[简体中文](cluster.md) · [Node operations](../deploy/cluster/NODE.md) · [Split gateways and hybrid fallback](private-media.en.md)

Follow these steps for a new deployment. For custom installations, see the import section below. One controller manages chat, room permissions, routes and reporting. Each Linux host runs an independent public gateway, TURN, a UDP forwarder, metering and a local SFU. SFUs can relay encrypted media over authenticated HTTPS when needed. Adding nodes does not raise meeting size limits.

The generated controller uses self-hosted media even when hosted on Workers. It does not enable billable Realtime fallback. Budget separately for hosting, traffic, DNS and Worker usage. For existing customized installations preserve deployed credentials and use the [advanced guide](private-media.en.md).

## 1. Create a private inventory

Use a clean release checkout, Git, Node.js 22 and an SSH client on the management machine. Each host needs the same release, its own public IPv4 and direct DNS hostname, Bash, Python 3.9+ and Docker Compose v2. Keep private files outside Git. Replace 3 with any integer from 1 through 1000.

```bash
npm ci
umask 077
base="$HOME/veilroom-private"
mkdir -p "$base"
inv="$base/inventory.json"
cluster="$base/first"
npm run cluster -- init "$inv" 3
```

Edit the JSON, replacing every example address. Do not enter passwords.

| Field | Meaning |
|---|---|
| controller / name | worker or docker, plus a dedicated Worker name or Docker project identifier. Check the target before overwriting a service |
| site | Canonical HTTPS room origin without a path, port or trailing slash. Configure DNS and domain binding separately |
| access | restricted requires a site call code. public lets anyone initiate managed calls and consume resources |
| mesh | Defaults to true with multiple nodes. Measures reciprocal paths for SFU cascading. Set false to skip SSH and select one node per meeting |
| id / host / ingress | Stable unique IDs n1 through n9999 for up to 1,000 hosts, distinct control hostnames without scheme, public IPv4 addresses. Participants can see ingress addresses |
| ssh | Trusted SSH alias or user@host. Verify host keys and configure non-interactive login first. The measurement account only needs Python, with no Docker access |
| region | Optional, defaults to global. Use up to 24 lowercase letters, digits or hyphens starting with a letter |
| https / controlPort | Defaults to external and 41443. Bundled caddy requires certificates on high ports. Explicit 443 enables legacy automatic issuance |
| limitGB | UTC calendar month admission guard in GB, default 500. Zero disables the guard. The provider may meter different traffic |
| uplinkMbps | Optional sustained egress budget available for meetings, in Mbps |
| capacityMbps / maxSessions | Optional new admission threshold and session plus credential limit. New bundles default to 48 sessions, range 1–64. Existing values are preserved |
| sfuWorkers | Optional integer from 1 to 4. Omit for automatic sizing based on available CPU |
| turnBps / turnMaxBps | TURN pool and single allocation cap in **bytes per second**, defaults 6000000 and 300000 |

Given an uplink budget, initial admission is 75% rounded down with a minimum of 1 Mbps. TURN uses 80% converted to bytes per second, capped at 60000000. The per-allocation recommendation divides the pool by 96, normally between 300000 and 600000 and never above the pool. Explicit settings win. For example, a 240 Mbps budget can use 180 Mbps admission and an explicitly larger TURN pool of 60000000 with 600000 per allocation. A configured pool does not guarantee throughput or represent a user count. Admission and monthly settings initialize new volumes only. Manage ongoing limits in /stats.

```bash
npm run cluster -- prepare "$inv" "$cluster"
```

The output contains separate n1, n2, n3 and control directories. Directory permissions are 0700 and original secrets and settings use 0600. Existing output is never replaced. Back up the complete bundle privately. Transfer only the matching node directory to each host over a trusted channel. Keep control, the inventory and other nodes' credentials off media hosts. Preserve ownership and modes.

## 2. Install each node and register startup

Allow TCP and UDP 3478, UDP 51000–51126 and UDP 52000–52127. Expose TCP 41443 for direct DNS-only HTTPS by default. The chat URL stays the same. On high ports bundled Caddy runs unprivileged. Provide a trusted full chain in secrets/tls.crt and matching unencrypted PEM key in secrets/tls.key, both mode 0600. DNS-01 renewal can run elsewhere. Only legacy Caddy on explicit 443 requires TCP 80 and 443. Keep 8090 on loopback, and TCP 8091 and UDP 51127 private. External proxies must forward only POST /v1/control to 127.0.0.1:8090. Disable logging, caching, response buffering and short timeouts for that path. See the [example](../deploy/Caddyfile.example). Verify nftables support, swap, core dumps and upstream log policies.

Run from the release root on each host. Adjust the ID and keep the installed directory at a stable path.

```bash
n="$HOME/veilroom/n1"
bash deploy/cluster/node.sh check "$n"
bash deploy/cluster/node.sh install "$n"
bash deploy/cluster/node.sh status "$n"
```

Choose one systemd scope. For user mode prefer [rootless Docker](https://docs.docker.com/engine/security/rootless/) with verified UDP forwarding and nftables. Ask the administrator to enable lingering if necessary. Use an existing low-port reverse proxy when needed. Membership in the [rootful docker group](https://docs.docker.com/engine/install/linux-postinstall/) effectively grants host root. The scripts never invoke sudo, change firewall rules or grant privileges.

```bash
bash deploy/cluster/node.sh unit-user "$n"
systemctl --user status veilroom-n1.service
```

For a system service an administrator should install and register from a trusted root-owned checkout, using a protected root-owned package such as /opt/veilroom/n1 and the unit-system command. Never run a user-writable script as root. Docker supervises the containers and systemd handles boot reconciliation and retry. An active (exited) unit reports a successful boot check. Use status for live health. See the [node manual](../deploy/cluster/NODE.md).

## 3. Measure and review

On the management machine sign in to Wrangler and set CLOUDFLARE_ACCOUNT_ID before planning a Worker deployment. Plans without this variable only allow export. Docker controllers use the local Docker context. Publication binds to the selected account or engine.

```bash
npm run cluster -- status "$cluster"
npm run cluster -- plan "$cluster"
```

The read-only checks cover signed identity and version, TURN, SFU, metering and admission readiness. With mesh enabled, SSH runs a fixed Python probe on each host. Each direction uses three TCP handshake measurements to the destination HTTPS endpoint, with at least two authenticated samples required. The median becomes the proposed route cost. Ten nodes require at most 270 handshakes over 90 directions. The test never sends long-term secrets to other nodes or saturates uplinks. Trust the measurement hosts and avoid proxy or CDN distortion. Up to ten nodes require every pair. Larger pools discard one-way measurements, warn about missing pairs and block disconnected graphs.

Review the controller target, permissions, live capacity, monthly limits, weights and proposed links. Equal starting weights allow browser path measurements, loss, load and capacity to guide placement. Cascading needs at least three participants and sufficient predicted benefit. The controller does not infer throughput from latency or increase spending limits on its own.

Replace PLAN_ID with the 16-character approval ID shown by plan. The proposal is bound to the checkout, configuration, credentials, target and measurements. It expires after 30 minutes. Changes to keys, code or live policy require a new plan.

```bash
id=PLAN_ID
npm run cluster -- show "$cluster" "$id"
```

## 4. Choose one approved action

Check for live meetings and active chats. Back up the previous controller, configuration and images. Applying a plan sets the target's media pool, access mode, ticket and operator credentials. Node health alone cannot detect all direct meetings. TURN credentials can remain outstanding for 55 minutes.

```bash
npm run cluster -- apply "$cluster" --approve "$id"
```

The Worker path runs a Wrangler dry run, then deploys with a private secrets file and preserves unrelated variables. Set up your domain and protect /stats and descendants separately. The repository disables workers.dev by default. Docker builds deploy/standalone.yml and publishes on 127.0.0.1:8080. Provide an HTTPS and WebSocket proxy. Docker restarts that controller at boot. Cloudflare runs the Worker. Neither path restarts media nodes.

For manual review or another pipeline, use export instead. Both actions consume the plan once the release directory exists. Create a new plan after a failure.

```bash
npm run cluster -- export "$cluster" --approve "$id"
```

The control/release-ID directory contains sensitive pool and worker.json files. Keep control/operator private for site administration. control/calls is the restricted host code. Check the /api/calls/release sample, node health in /stats and a real two-browser TURN and SFU session including presentation and teardown.

When a participant leaves or changes SFU, the controller asks the previous node to release the old seat. If that fails and the lease remains valid, it retries once after 18 seconds with a fresh signature. Cleanup runs in memory without delaying the new route. An extended outage or controller eviction can leave old sessions counted until expiry. Check participants, sessions, TURN allocations and bridges before maintenance. Do not reset counters to force a cutover.

## Expansion and rollback

Append new nodes to the same inventory without changing existing identities or settings. Transfer only new packages and install the new nodes. Run plan on the expanded directory and review it again.

```bash
next="$base/expanded"
npm run cluster -- prepare "$inv" "$next" --from "$cluster"
```

Rerun plan to update link measurements. Upgrade a single idle node at a time after checking spare capacity. Use the [node manual](../deploy/cluster/NODE.md) to perform upgrade or rollback. Keep controller deployment records. Restore a verified Worker version or rebuild Docker with the previous release and matching keys. Preserve current counters and volumes. For separated gateways and Cloudflare fallback, see [advanced deployments](private-media.en.md).

## Large meeting capacity tests

A private SFU with eight or more callers can recover a failed receive transport over authorized TCP relay on that gateway without republishing. This consumes TURN allocations and credentials under existing bandwidth and monthly guards. Standby clients can retry missing path samples after an incomplete measurement. If only one gap remains, a dual-standby seat may recheck that single path once within the original quota. A retry never refreshes the original timestamp or invents scores. Automatic quality bounds gallery previews and microphone bitrate at large sizes. Explicit quality, P2P and TURN calls are unchanged.

Each caller generally needs a publisher and a subscriber on each live or reserved SFU. With 16 callers, 32 sessions leave no room for retries or TURN. An idle node with 48 slots can host a first standby. With 64 slots another independent node can also host a second standby. From 12 callers, the second standby requires projected bandwidth and base SFU sessions at or below 60% and load below 55%. The first uses the existing 75% and 70% thresholds. If the unchanged roster acknowledges both reservations and all clients support retention, the second can survive the first takeover. Roster changes and revocation still release reservations.

Check the busiest instance, per-instance sessions and estimated spare capacity in the protected /stats panel. Existing installations retain their policy. Back up settings before adjusting the live limit. Do not edit an installed bundle. Run these tests on an isolated Docker engine with room for 16 browser pages and three private nodes.

```bash
args=(--people 16 --workers 4 --rich --failures 2)
bash scripts/verify-capacity.sh "${args[@]}" --sessions 48
bash scripts/verify-capacity.sh "${args[@]}" --sessions 64
```

Use `--hold-ms 12000` for a longer sustained window or `--no-standby` for cold recovery. The lab verifies individual decoded streams, changing presentation pixels and tab audio, consecutive UDP outages, post-share playback and cleanup. It does not predict public network latency.

To exercise a larger TURN pool, add `--turn-bps 60000000 --turn-max-bps 600000` to the 64-slot lab run. Both values are bytes per second. Defaults remain 6000000 and 300000. The lab does not change production settings. `mediaMs` marks the start of continuous media coverage. `completeMs` also requires the expected standbys. The stop-share clock starts at the click. `tcpPublishers` and `tcpReceivers` count observed transports independently of credentials.

## Private media fast failover

Without a ready standby, clients exchange fresh session identities with authenticated participants while opening replacement transports. They retain at most the latest targeted publication per seat, then recheck membership, meeting generation and both session identities before delivery. Publishing and receiving negotiate independently. Both must be ready before acknowledging a spare.

Old and new sessions can overlap during a regional move. Planned moves follow primary capacity checks. A preparation deadline alone does not grant extra recovery TURN capacity. When the first placement check finds all ingress nodes busy, a later routine sample can qualify a spare. The controller does not repeat an issued placement for the same roster and measurements.

For self-hosted meetings of eight or more, automatic quality reduces camera bitrate while presenting. The focused speaker keeps an existing camera track when possible. New tracks attach after server acceptance and detach immediately upon revocation. A new display starts at up to 384 pixels on its long edge, then ramps up through 512 pixels. A handoff starts at up to 512 pixels. If the browser reports a screen budget below 125 kbps, this can temporarily drop to 288 pixels (320 for documents). Two samples at 225 kbps or above release that tier. Manual quality choices remain in effect.

Start and stop also record per-track playback alongside the full window. The sharing phase starts when the sender sees the stop control. The share-local event separately records the time from the simulated source click to that control. Stop timing starts at the click and checks that receivers have detached both presentation tracks.

The lab starts timing at the outage request. It immediately stops only the disposable UDP forwarding container owned by this run. Earlier results included a one-second grace period for the placeholder process. Recovery retains the full-window `mediaMs` and `completeMs` checks and adds `playbackMs` and `playbackHeldMs`. The additional check compares each new track on the new path against its first usable sample. Every endpoint must show progressing audio energy, decoded frames and playback clocks, with changing screen markers. A first frame, a connected transport or buffered media on the retired path cannot qualify by itself. The original comparison across roughly 1.6 seconds must still pass.

After consolidation onto a faster gateway the controller checks spare placement again. It can reorder reservations so the second spare meets the stricter capacity threshold.

A busy self-hosted SFU can request verification after roughly 300 ms of receive silence in large meetings. With up to three active and candidate gateways combined, independent checks may overlap, starting at least 220 ms apart with at most five concurrent requests. When the same gateway fails twice, an ordinary standby with full acknowledgements, valid signatures, matching releases and enough capacity may take over while slower checks finish. Split routes retain bridge checks. Cold selection and host pressure exceptions still await all reports. Probe deferral during handoff does not refresh prior measurements.

When a private SFU rejects relay assistance for an active seat or a replacement after retirement, the controller checks the gateway again. Capacity pressure triggers promotion only after two signed checks confirm blocked load, bandwidth or session capacity and an acknowledged standby still has headroom. A CPU spike or a browser report alone cannot trigger this promotion.

If inbound media stalls, the browser sends only the current meeting identifier over the authenticated room channel. The server checks the seat and meeting generation and coalesces repeated notices. Early migration requires two failed checks of the same path and a signed, compatible replacement with spare capacity. Routine polling continues. A local connectivity loss follows the existing reconnect and consent rules.

- At least two callers in a private SFU meeting must all enable measurement and fast failover and have valid samples for the same spare. Counting two sessions and 3 Mbps per caller, projected utilization must stay within 75% of both limits with load below 70%. A timed-out health read can trigger one further evaluation after 20 seconds. If no spare qualifies, the active call continues.
- With unanimous consent, up to two distinct private SFUs can be prepared. Prefer unused nodes. In a cascade, a secondary ingress can also reserve capacity for the whole meeting. Each standby needs independent capacity and signature checks, credentials and readiness from all callers. When one ingress and one standby fail together, another ready node can take over. Without a healthy standby the room must reconnect.
- A standby uses ICE, DTLS, keepalives and control traffic. Each caller can have up to two sessions per standby node, four extra sessions in total, without renewal. In video meetings of 12 or more, a measured and verified standby may additionally grant one shared same-node TCP credential per seat for independent send and receive allocations when it still fits within 75% of the session ceiling. Receive-only preparation remains the default. Preparing both directions requires a verified TURN pool estimate and room for two allocations per existing and proposed credential within 75% of the allocation ceiling. A 16-person standby can then occupy 32 SFU sessions and 16 TURN slots on an idle 64-slot gateway. It never provisions additional Cloudflare Realtime paths. Node-level room and session counts may include standbys. Do not sum them as unique callers. Setup, membership changes, renewals, full nodes, older clients or an opt-out can require a fresh connection.
- The existing end-to-end media encryption applies throughout. Standby senders have no capture tracks attached. Promotion requires all seats to acknowledge readiness and uses the current media sources, preserving mute, paused presentation and camera state. Roster changes cancel all reservations. Rejection and timeout affect only the failed standby. Measured recovery times are not guarantees.

## Global routing and automatic tuning

Above ten nodes, the controller uses a signed directory. Assign each node a region. The optional top-level fields below require ap, na and eu in the inventory.

```json
{
  "defaultRegion": "eu",
  "areas": {
    "colo:SIN": "ap",
    "country:US": "na",
    "continent:AS": "ap"
  }
}
```

- Worker runtime hints are checked in colo, country and continent order. Unmapped requests and Docker use defaultRegion or the first region. Client location headers and route names have no authority. With consent the browser probes up to four nodes, retaining the current route and including another region where possible. Probed endpoints see the connection IP. Initial admission checks at most eight candidates using real path measurements and available capacity. Admission can fail if that shortlist is unavailable even when another node has space.
- Up to ten nodes retain full probing. Larger deployments use regional and interleaved rings with at most six peers per host. Eight SSH sources can run concurrently with three connections per source. At 1,000 nodes this covers at most 3,000 pairs. A connected measurement graph does not enable multi-hop forwarding. All SFUs in a split require direct reciprocal measurements for every pair.
- The plan ranks regional primary and backup choices by links, load and spare capacity. Estimated available SFU seats are the smaller of half the remaining sessions and one third of remaining Mbps, rounded down. The CLI previews 20 nodes and 24 link changes. Review all entries in the private control/plan-ID.json before approval. Large pools rotate candidates per meeting, giving each approved local suggestion one extra position in the rotation. Live health and browser results can override them. Rerun plan and approve to refresh the snapshot. Existing bandwidth limits, weights and monthly caps stay unchanged.
- For Workers, MEDIA_NODES describes the signed directory. Up to 40 private shards starting with MEDIA_POOL_01 hold up to 4,903 bytes each. Long hostnames or large mappings can reduce the maximum pool size. Generation fails above budget. Check available account bindings and publish all worker.json fields together. Docker uses the complete signed pool file. Missing, mixed or invalid shards disable the self-hosted pool. Only controllers read the full directory.
- /stats checks ten nodes per page and separates page totals from site totals. Large-pool public release verification rotates ten samples every 30 seconds. Use status for a full check. Run the following isolated test with synthetic nodes and local workerd.

```bash
npm run build
node scripts/verify-global-directory.mjs --dry-run
```

## Import existing nodes

Reuse standard bundles directly or expand with prepare --from. Older node.env files without CONTROL_PORT retain 443. New nodes default to 41443.

For custom installations prepare an owner-only JSON file containing name, site, controller, MEDIA_PROVIDER (self-hosted or hybrid), the original MEDIA_TICKET_KEY and MEDIA_NODES. Supply the original array or its JSON string. Keep id, control, ingress, key, sfu, turn and any probe flag and reciprocal links. Use a canonical HTTPS origin such as https://edge.example.org:8443 for control. A missing port means 443. Optionally map IDs to region labels in regions. With mesh omitted or false, original links are preserved. To remeasure, enable mesh and provide hosts mapping IDs to unique SSH aliases. Omit operator codes and cloud tokens.

```bash
old="$base/legacy.json"
view="$base/imported"
chmod 600 "$old"
npm run cluster -- import "$old" "$view"
npm run cluster -- plan "$view"
```

Import is local. Planning contacts the listed services to prepare the comparison. Imported directories reject apply and re-provisioning. After review, export produces only the private directory patch. Keep the current ticket key, access policy, fallback and counters. Protect the output as it includes gateway keys. This workflow never installs systemd, migrates hosts or replaces running volumes. Schedule a separate idle window and backup before any cutover.

### A reserved route under host pressure

Prefer a normally eligible ready route. Only after a path failure, when no other ready standby passes, can the controller reuse negotiated transports on a CPU-busy host. This requires unanimous acknowledgment, valid per-seat reservations, sufficient reported sessions, verified signatures and release identity. Host CPU must be at least 90%, both services must have scoped measurements and their CPU and busiest event loop readings must all be below 55%. Maintenance, monthly limits and whole-room egress checks remain in force. This exception never opens new sessions or initiates a planned move.
