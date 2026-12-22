# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

VeilRoom (`v3.8.7`) supports ephemeral encrypted chat, audio-only meetings and video calls. Browsers use `@noble/*` for hybrid peer and relay handshakes and Web Crypto for encoded media. The relay handles routing metadata, authenticated meeting control and ciphertext. It has no access to plaintext chat, media keys or media content.

## Project identity and compatibility

[VeilRoom](https://github.com/Banezzz/VeilRoom) is a standalone repository. Use `Banezzz` for product attribution. Preserve Git history, the original ISC notice and third-party notices. The production origin is https://privacy.curvlabs.xyz/.

The existing Worker name (`nodecrypt`), Durable Object bindings and identifiers, browser preference and trust keys, and `NodeCrypt` protocol domains are compatibility values. Do not rebrand those strings. Changing them can split room state, invalidate tickets or break key derivation. Keep the manifest ID and scope at `/`.

## Common Commands

Use Node 22. Build assets before launching the local Worker.

```bash
npm ci
npm run build
npm run dev
```

Run `npm run deploy` to publish a built Worker when deploying. For the alternative Node.js relay, use `npm run build:docker` to omit the operator dashboard. Serve `dist/` separately over HTTPS and proxy WebSocket upgrades to the relay.

```bash
cd server && npm ci && node server.js
```

## Architecture

### Three-Tier Structure

```
SHARED (shared/)
  ├── meeting.js        # MeetingDirectory for both relay implementations
  └── relay-crypto.js   # Full-stack PQ v3 relay signaling (ML-DSA-65 + X25519 + ML-KEM-768 + HKDF-SHA256 + AES-256-GCM)

CLIENT (client/js/)
  ├── crypto.pq.js      # Peer-to-peer PQ hybrid E2EE v2 (X25519 + ML-KEM-768, PBKDF2-SHA256, HKDF-SHA256, AES-256-GCM, Safety Number)
  ├── NodeCrypt.js      # Core protocol & WebSocket engine (imports ./crypto.pq.js and ../../shared/relay-crypto.js; routes ?r=<32-hex>)
  ├── main.js           # App bootstrap, module orchestration
  ├── ui.js             # UI rendering, forms, Safety Number & Security Architecture modals
  ├── chat.js           # Message handling and display
  ├── chat-expiry.js    # In-memory retention and emergency cleanup
  ├── invitations.js    # Fragment sealing, split-key redemption and local QR generation
  ├── privacy-center.js # Capture state, transport privacy and local shortcut preferences
  ├── room.js           # Membership, /api/calls discovery and active room transitions
  ├── room-call.js      # Call membership, signaling, consent, devices and teardown
  ├── call-view.js      # Policy, preflight, meeting layouts and controls
  ├── meeting-view-*.js # Device checks, gallery, members, templates and labels
  ├── local-audio.js + local-effects.js # On-device processing and lifecycle
  ├── meeting-tools*.js # Live marks, presentation selection, masked polls and PiP
  ├── call-network.js   # Track roles, per-source stats and bitrate adaptation
  ├── call-meter.js     # Local speaking indicators
  ├── call-media.js     # Capabilities, codec selection and fresh track keys
  ├── call-frame-worker.js + call-frames.js  # Encoded frame AEAD and replay rejection
  ├── call-mesh.js      # Pairwise WebRTC, direct or relay-only
  ├── call-sfu.js       # Cloudflare Realtime publication and subscription
  └── util.*.js         # Utilities (i18n, theme, settings, file, emoji, etc.)

SERVER (two deployment options)
  ├── worker/index.js   # Cloudflare Workers + per-room sharded ChatRoom Durable Object (WebSocket Hibernation + auto-ping)
  ├── worker/calls.js   # Optional managed call APIs and short-lived access controls
  ├── worker/usage.js   # Shared Realtime egress and deployment ceilings
  ├── worker/traffic.js # Volatile media buckets and the numeric operator threshold
  └── server/server.js  # Node.js 22 ESM WebSocket server (ws@^8, imports ../shared/relay-crypto-core.js)
```

### Large meetings

Ensure initial same-gateway TCP only applies to opted-in private video seats with signed capacity. Exercise post-share fullscreen and manual layout restoration. Use the isolated Docker capacity lab for 10 and 16 callers. A nominated pair alone is insufficient. Check 240 directed audio paths and gallery video, 15 changing shared images and 15 presentation audio paths, two consecutive outages and zero sessions after departure. Keep spare, recovery and repair request windows distinct, bound per-seat openings and verify retirement against the live session owner. Additional worker threads share only encrypted RTP. Test usage, mute and leave paths when changing the scheduler.

### Security Model (Full-Stack Post-Quantum v3.8.7)

VeilRoom strictly separates peer-to-peer content encryption from relay signaling, using audited `@noble/*` pure-JS cryptography on both layers:

1. **Peer-to-Peer E2EE (Post-Quantum Hybrid v2 — `client/js/crypto.pq.js`)**:
   - **Hybrid Key Exchange**: `X25519 + ML-KEM-768 (FIPS 203)` ephemeral key agreement protects against both classical and harvest-now-decrypt-later quantum adversaries.
   - **Room Password KDF**: `PBKDF2-SHA256` (210,000 iterations) derives room-isolated secret material from the room password.
   - **Transcript-Bound Key Schedule**: `HKDF-SHA256` binds the handshake transcript and room secret into directional send/receive keys plus a 128-bit (8 × 4 uppercase hex) **Safety Number** for out-of-band MITM verification.
   - **Authenticated Encryption**: `AES-256-GCM` AEAD with directional anti-replay counters encrypts all peer-to-peer messages, images, and file volumes.
2. **Relay Signaling Layer (Post-Quantum Hybrid v3 — `shared/relay-crypto.js`)**:
   - `TLS 1.3 + ML-DSA-65 (FIPS 204) / X25519 + ML-KEM-768 (FIPS 203) / HKDF-SHA256 / AES-256-GCM` authenticates signaling. The relay handles policy, opaque member IDs, admission, presenter state and room authorization. Peer messages and media keys stay encrypted through this layer.
   - Legacy `elliptic`, `js-chacha20`, `aes-js`, and `js-sha256` are completely removed and banned by Gate D.
3. **Media protection** uses per-track AES-256-GCM over encoded WebRTC frames in every mode. Deliver random track keys through authenticated PQ peer envelopes. Keep key material out of SDP, API payloads, logs and chat history. Install transforms synchronously when transceivers are created. Reject unprotected or replayed frames. Rotate SFU publisher keys on membership changes.

### Room calls

- **Room authority.** `shared/meeting.js` serializes meeting commands in both the Worker and standalone server. The first meeting-capable socket to enter an empty room becomes host. Bind every actor to their authenticated socket. Send the host-only resume proof over encrypted signaling. Retain only its digest in the room. Rotate the proof on recovery or transfer. Preserve the 20-second grace window without persistent timers. Destroy state when the last meeting-capable member leaves.
- **Policy and admission.** Only the host can configure an idle room. Any admitted member can start a permitted meeting. Restricted managed services also require the host to authorize the room first. Bind participants to the same server-confirmed ID, revision, type and transport. Preserve chat when a caller is denied or removed. Locking prevents new guest admission. Only the host requests participant mutes, transfers authority and ends a meeting for everyone.
- **Transport choice.** Automatic mode prefers SFU from the first member to accommodate later arrivals, then TURN if available. Direct P2P requires explicit IP consent every time. End an over-budget managed session before offering a fresh direct join. Never silently switch to P2P. Limits including the initiator are 12 voice or 4 video on direct/TURN and 16 on SFU.
- **Media.** Keep the four source roles `mic`, `camera`, `screen` and `system` distinct. Assign the extra camera preview its own key, tag and replay window. Install authenticated transforms before sending. Voice-only meetings exclude camera and presentations. Confirm every new or replacement share, request system audio only by opt-in and apply any mask locally before publication. The presenter limit is one by default, two with `multiShare`. Degrade encoding on poor samples without removing visible camera tracks or subscriptions. Respect hidden views, focus selection and presenter authorization. Negotiate quality within the selected transport, prioritize speech and stop capture on teardown, loss of signaling, room change or offline.
- **Local processing.** Previews and tests must not publish. Muted detection is opt-in and disables the outgoing track even while the private signal is measured. Retire any published auto-framing track before waiting for a new privacy effect. An interrupted change must leave the camera off across reconnects until the participant explicitly reopens it. Keep RNNoise, segmentation, image decoding and framing local. Fail closed if an effect stops. Enable captions only with `processLocally` and a ready speech pack. Never route transcripts to a cloud recognizer.
- **Collaboration.** Scope whiteboard, live captions, ink and laser messages to current participants via encrypted peer envelopes. Do not replay them through chat. Scope annotations to the active presentation. Polls use a fixed roster of 3–16 participants including the host and 2–6 options. Cancel on roster or host changes, or after three minutes. Avoid claiming protection against collusion.
- **Invitations.** Keep v2 six-part decoding and v3 authenticated compact encoding in `invite-codec.js`. Never put room or user data in rich clipboard labels. Default to `#i=` with a versioned destination and full SHA-256 commitment to the sealed v3 fragment. In `online-invite.js` keep one in-memory sender per issuing room, verify the encrypted peer delivery before redemption and never store a token mapping. Keep `#invite=` available for the same grant. Generate both QR formats locally. For host links, derive the key from fragment material and a relay-held share. Keep one grant per room for 600 or 3,600 seconds. Redeem only after explicit submission. Replacing or revoking a grant cannot revoke a disclosed password. Guest links carry only the room name. Keep legacy links readable.

### Recipient and privacy boundaries

- Keep text drafts in room memory by authenticated connection ID. Never re-target a private send after a disconnect. Inert background controls, reply scope and upload recipients need independent checks.
- A relay connection alone does not imply a verified member. Keep the solo call, approval request and suspended states distinct. Check display capture independently of receiving shared tracks.
- Hide QR pixels and invite URLs inside the dialog on page hide. Default notifications to generic content and never preview private messages. Degrade preferences to memory when storage is blocked.
- Run `node scripts/verify-ux.mjs http://127.0.0.1:8787` against a local Worker with Playwright and Chrome. Keep operator form drafts separate from usage snapshots and clear them on sign-out.

| Regression boundary | Check |
| --- | --- |
| The active call survives cancellation, a verification timeout or a mismatched destination password. Edited joins cannot resume with stale credentials. | `tests/unit/room.test.js`, `tests/unit/invite.test.js` |
| A presenter never sees a live QR or URL in the invitation dialog, even while paused. | `tests/unit/invite.test.js` |
| Native dialogs isolate background input. Pending photos preserve order and editing a node cannot pause alerts. | `scripts/verify-ux.mjs`, `tests/unit/node-panel.test.js` |
| Recovery must rotate per-peer SFU sessions, reject stale messages and keep the same admission limits. | `tests/unit/room-call.test.js` |
| Replace a closing WebSocket on network return, preserve a connecting one and restore SFU screen detail after sustained recovery. | `tests/unit/crypto.pq.test.js`, `tests/unit/call-network.test.js` |
| Suppress stale receipts until the presentation roster returns. Keep TURN replacements relay-only and bounded by the existing ticket. | `tests/unit/media-health.test.js`, `tests/unit/room-call.test.js` |

### Key Design Principles

- Keep the room password local. Configure public or restricted hosting independently of authentication to `/stats`. Require scoped, revocable HTTP media credentials linked to an active seat.
- Do not persist messages, media, track keys, drawings, captions, individual poll data or caller-entered codes. Hibernation attachments contain bounded signaling and meeting state, including temporary invitation material. Distinguish this from the relay identity key, rotation state, numeric budget setting, operator-managed secrets and local UI preferences.
- Snapshot message expiry on insertion. Use a visible foreground bubble to begin a read timer and prevent read receipts. Sweep overdue messages on resume. Release attachment buffers and previews when a message expires. Emergency exit must also close all rooms and clear drafts.
- Ephemeral forward secrecy via fresh per-session hybrid keys and zero message history
- Room-based cryptographic isolation via PBKDF2-SHA256 + HKDF-SHA256 key binding
- Out-of-band MITM verification via peer Safety Numbers (`X25519 + ML-KEM-768 · AES-256-GCM`)

## Build Configuration

- **Vite** builds `client/` and the required shared browser code into `dist/`. Self-host MediaPipe and RNNoise runtime assets under `/bundles/<hash>/effects/`. The manifest enables installation on compatible browsers without an offline content cache. Keep the standalone build free of the operator page.
- **wrangler.toml** configures Cloudflare Workers with Durable Objects binding
- **Dockerfile** uses `node:22-alpine` builders + `alpine:3.21` runtime, copies `shared/` into both build stages and `/app/shared/`, includes `/app/server/package.json` (`"type": "module"`), and symlinks `/app/node_modules -> /app/server/node_modules`
- Manual chunk splitting: `crypto-libs` (`@noble/*` only)
- Source maps disabled for privacy

### Deployment verification

`scripts/build-proof.mjs` embeds the exact clean build identity. Workers production builds place the script and stylesheet inside their document, pin the exact startup bytes through CSP hashes from the asset binding, then fingerprint the sorted public client files. The Workers verifier reconstructs the manifest from the same response as the HTML. The template omits its own document hash and size. Fill those from the raw bytes and compare the whole manifest against GitHub before following any paths. The separate JSON remains for compatibility. Load only the build-pinned same-origin emoji catalog and keep picker preferences in memory. Never derive allowed hashes from request headers or fetched HTML. Standalone and managed Docker builds use SRI on external room assets. Exclude the operator bundle and the manifest itself. Keep build paths and timestamps out of output. Configure Workers Builds with the correct public `VEILROOM_REPOSITORY`. The main-only status job publishes the verified manifest digest with no checkout. Never give pull request builds write credentials. Preserve the HTML no-transform directive.

`client/js/release-dialog.js` and `release-proof.js` must contact GitHub only on explicit request. Never send location fragments, query strings or credentials. Do not describe a client match as proof of server behavior. Check a trusted build with `node scripts/verify-deployment.mjs https://privacy.curvlabs.xyz` from an independent clean checkout.

## Cloudflare Workers Specifics

- Entry: `worker/index.js`
- WebSocket upgrades are sharded per room via `?r=<32-hex>` into distinct `ChatRoom` Durable Object instances
- `ChatRoom` uses the **WebSocket Hibernation API** (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) with automatic ping/pong handling
- Static assets served from `dist/` via ASSETS binding
- Server identity key pair (`ML-DSA-65`) rotates automatically inside Durable Object storage

### Managed media setup

Direct calls work on Worker and standalone relays. Cloudflare TURN and SFU require Worker-side `TURN_KEY_ID` + `TURN_KEY_API_TOKEN` or `SFU_APP_ID` + `SFU_APP_SECRET`. Hosting is restricted by default and requires `CALL_ACCESS_CODE` for managed calls. Setting `CALL_HOST_ACCESS=public` grants site-wide host access without that code. Keep all service credentials server-side. `GET /api/calls` advertises configuration. Test actual media separately. Leases expire after 55 minutes. Renew only current authenticated seats within the renewal window and rotate sending keys. Validate active membership, SFU session ownership and subscription scope on every media API request. TURN credentials may outlive a revoked ticket until provider expiry. See [configuration](README_EN.md#optional-cloudflare-realtime-setup) and [cost and usage](README_EN.md#cost-and-usage).

### Private media pool

- Use a unified lobby. Host restrictions belong in advanced settings. Automatic transport prefers SFU, then TURN, then direct with consent.
- Probe only operator-enabled pools after admission and user choice. Preserve the one-meeting pin and never forward client-supplied addresses. Test bounded reports and 5/10-person selection via `tests/unit/path-probes.test.js`.

- See [private deployments](docs/private-media.en.md). Only the control service sees the inventory. `worker/providers.js` selects a route for the first authenticated media request, pins an opaque ID to the authoritative meeting and excludes it from the public snapshot. Never accept a route or URL in a participant request.
- The gateway terminates TURN and proxies SFU UDP to a colocated service or a dedicated private overlay. The SFU uses ICE Lite, strips remote candidates and exports only configured ingress candidates. Never publish origin coordinates or include operator inventory, environment files, SDP or real deployment details in examples and diagnostics.
- Keep cloud egress and per-gateway counters separate. Use one authoritative routing plan per meeting. Bridge only signed, room-scoped subscriptions between enrolled gateways. Migrate only through the authoritative directory, change the meeting ID and seat epochs, and keep direct fallback consent mandatory. Never persist activity tokens, participant data or room labels. Keep the default standalone build free of managed requirements.
- Run `bash scripts/verify-private-media.sh` for isolated Chromium calls and access controls. Verify traffic separation from an external network before any public rollout.

### Operator usage dashboard

Serve the unlinked operator page at `/stats`. Use the distinct `CALL_USAGE_CODE` as an in-memory bearer credential for same-origin `POST /stats/api/usage` (empty body) and `POST /stats/api/policy` (JSON with only integer `stopGB` from 0 to the deployment ceiling). Never authorize either endpoint with a call ticket. Keep `CALL_ACCOUNT_ID` and `CALL_ANALYTICS_TOKEN` server-side. Scope tokens to Account Analytics Read. The legacy `CALL_STATS_HOST` returns 410.

- Use shared TURN + SFU egress from the UTC `CALL_CYCLE_DAY` (1–31, default 1, clamped to month end). Cache at most 30 seconds per isolate. The dashboard refresh interval is 60 seconds. Browser alerts for 80% of the guard, projected overrun or daily anomalies require an open dashboard and notification permission.
- `CALL_STOP_GB` sets the deployment ceiling (0–1,000 GB, default 950). The operator can lower it with a preset or custom integer. Persist only that numeric site-wide setting for cost control. `CALL_VIDEO_STOP_GB` can reduce new video issuance further. Check new managed requests against account totals. On failed analytics, block new issuance without inferring exhaustion. Metered rooms poll approximately every 60 seconds. On confirmed total exhaustion, end managed meetings and preserve chat. Require renewed consent for direct calls. Provider latency, outstanding credentials and other applications preclude a hard zero-cost guarantee.
- `CALL_DEFAULT_QUALITY` accepts `auto`, `low`, `standard` and `high`. Keep recent anonymous RTP payload samples for audio, camera and sharing in memory only, for five minutes. They may disappear on eviction. Never use those samples to authorize spending. Use account totals from Cloudflare GraphQL, subject to reporting delays, sampling and other applications’ activity.

## Verification & Contract Gates

| Provider behavior | Executable check |
| --- | --- |
| Move the end of the analytics query with every refreshed snapshot, including within a single UTC day. | `tests/unit/usage.test.js` via `npm test` |
| Empty POSTs can contain zero-byte streams. Reject actual bytes on the operator endpoint. | `tests/unit/usage.test.js` via `npm test` |
| A new SFU offer can regroup an existing encrypted receiver. Keep its transform and reject unknown tracks. | `tests/unit/call-sfu-browser.js` with a local RTP forwarder |


In a default, direct-only checkout with Node 22 and current Chrome, build once and choose the relevant browser checks. The core harness starts local Wrangler, runs two independent browser contexts and records evidence. The optional local call checks use synthetic sources and real WebRTC.

```bash
npm test
npm run verify:contract
npm run build
npm run verify:e2e -- --evidence-dir /tmp/verify-veilroom-proof
```

```bash
npm run verify:e2e -- --voice --calls
```

GitHub Actions CI (`.github/workflows/ci.yml` and `.github/workflows/main.yml`, Node 22 via `.nvmrc`) runs on `pull_request` and `push` to `main`: `npm ci`, `npm run verify:contract`, `npm run lint`, `npx eslint shared tests/unit/crypto.pq.test.js tests/unit/fileTransfer.test.js tests/unit/room.test.js tests/unit/worker.test.js`, `npm test`, `npm run build`, and `cd server && npm ci && node --check server.js`.

For full real-browser verification procedures and user-POV journeys (including `--url <deployed-url>`, `--ignore-cf-jsd`, and `--doctor-only`), use the project-local skill in `.agents/skills/verify-veilroom/SKILL.md` and its feature map in `.agents/skills/verify-veilroom/features/README.md`.

### Rule ↔ Gate Enforcement Table

| Engineering Invariant | Enforcing Gate / Test |
| --- | --- |
| `worker/index.js` only exports handler functions/classes (`default.fetch` + Durable Object/helper functions); constants live in `worker/utils.js` (workerd entrypoint safety) | `npm run verify:contract` — Gate A (`scripts/check-worker-contract.mjs`) |
| When `client/js/` imports async `fflate` (`deflate`/`inflate`), Worker CSP includes `worker-src 'self' blob:` while `script-src` excludes `'unsafe-inline'` and `blob:` | `npm run verify:contract` — Gate B (`scripts/check-worker-contract.mjs`), `tests/unit/worker.test.js`, `npm run verify:e2e` |
| Client file volume size fits inside Worker WS frame cap (`Math.ceil(DEFAULT_VOLUME_SIZE * 2.5) <= MAX_WS_MESSAGE_BYTES`) and multi-peer batches stay `<= 512 KB` | `npm run verify:contract` — Gate C (`scripts/check-worker-contract.mjs`), `tests/unit/fileTransfer.test.js` |
| Full-stack post-quantum enforced (`@noble/*` in `package.json`; `client/js/crypto.pq.js` imports `ml_kem768`/`x25519`/`gcm`/`hkdf`; `shared/relay-crypto.js` imports `ml_dsa65`/`ml_kem768`/`x25519`/`gcm`/`hkdf`/`sha256`; wired into `client/js/NodeCrypt.js` and `worker/index.js`) and legacy `elliptic` / `js-chacha20` / `aes-js` / `js-sha256` banned across `package.json`, `client/js/`, `worker/`, `shared/` | `npm run verify:contract` — Gate D (`scripts/check-worker-contract.mjs`) |
| Durable Object WebSocket Hibernation (`ChatRoom` defines `webSocketMessage`, `webSocketClose`, `webSocketError`; worker calls `acceptWebSocket` and `serializeAttachment`) and per-room sharding via `?r=<32-hex>` | `npm run verify:contract` — Gate E (`scripts/check-worker-contract.mjs`), `tests/unit/worker.test.js` |
| Signed media requests must run in the configured Workers runtime | `npm run verify:contract` runs `scripts/check-media-runtime.mjs` against a loopback gateway. |
| Hybrid selection, room migration and aggregate privacy | `tests/unit/media-pool.test.js`, `tests/unit/media-operations.test.js` and browser ICE assertions in the private media lab. |
| Restricted TURN container startup | `bash scripts/verify-private-media.sh` exercises coturn with the production capability set. |
| Durable Object cold-start serialized via `blockConcurrencyWhile`, WebSocket `Origin` checked, malformed handshakes/oversized frames rejected without logging secrets | `npm test` (`tests/unit/worker.test.js`) |
| End-to-end room join, PQ Safety Number parity (`checks.pqSafetyNumberParity`), encrypted messaging, small + multi-volume (350 KB random) file relay & SHA-256 download integrity with 0 app CSP/runtime errors (optional `--ignore-cf-jsd` for live CF Edge root-document inline script audit) | `npm run verify:e2e` (`.agents/skills/verify-veilroom/scripts/verify-e2e.mjs`) |
| Host recovery, concurrent starts, admitted initiation, capacity, one or two presenters and ticket revocation | `tests/unit/meeting.test.js`, `tests/unit/worker.test.js`, `tests/unit/call-api.test.js` |
| Call consent, device cancellation, independent tracks, ICE restart and subscription recovery | `tests/unit/room-call.test.js`, `tests/unit/call-network.test.js`, optional `tests/unit/call-mesh-browser.js` and `tests/unit/call-sfu-browser.js` |
| Operator authentication, UTC cycle, budget policy and issuance guards | `tests/unit/usage.test.js`, `tests/unit/call-api.test.js` |
| Message cleanup, masked votes and presentation tools | `tests/unit/chat-expiry.test.js`, `tests/unit/meeting-tools.test.js` |
| Local effects and microphone consent | `tests/unit/local-audio.test.js`, `tests/unit/local-privacy.test.js`, optional `tests/unit/local-effects-browser.js` |
| Frame authenticity, replay rejection, wrong-key rejection and participant key rotation | `tests/unit/call-sfu-frames.test.js`, `npm run verify:e2e -- --calls`, optional local `tests/unit/call-sfu-browser.js` |
| Ten-person encrypted audio-only meeting | `npm run verify:e2e -- --voice` |
| Automated PR / `main` verification pipeline (contract gates, lint, unit tests, Vite build, standalone server syntax check) | `.github/workflows/ci.yml` and `.github/workflows/main.yml` |

## Interface invariants

- The lobby in `entry.js` is immediately interactive. Keep the two entry paths separate. Generating missing credentials only applies to creation. Resolve same-origin invitation fragments locally, confirm redemption explicitly and never auto-start devices. Keep room policy in the form WeakMap until the relay accepts the host settings.
- Scope notes and reactions to authenticated peers and original private recipients. Quotes reference retained local messages by ID. Clear quotes, pins, search results, retry state and file references on expiry. Require original recipients for retry. Do not persist communication content.
- Bind safety number checks to the live authenticated peer and room in memory. Keep QR generation on device and report GitHub build status separately. Permission inspection must not start capture.
- Share receipts travel through peer envelopes, scoped to the current share revision. A frame callback or detached media source is only a client observation. Do not publish window titles. Keep hidden views, speaker subscriptions, presenter grants, document priority and the eco encoder profile distinct.
- The hosted operator route is protected by a separate path-scoped Cloudflare Access app. Keep same-origin credentials on both operator API calls, block redirects and continue to validate the independent operator secret. Access is deployment infrastructure and must not become a prerequisite for local or standalone chat.

## Development Notes

- Client is vanilla ES6+ JavaScript (no framework)
- Both peer-to-peer E2EE (`client/js/crypto.pq.js`) and relay signaling (`shared/relay-crypto.js`) use audited `@noble/*` pure-JS packages (`@noble/post-quantum`, `@noble/curves`, `@noble/ciphers`, `@noble/hashes`); `elliptic`, `js-chacha20`, `aes-js`, and `js-sha256` are banned
- HTML sanitization via DOMPurify
- User-facing terminology is unified on **"Room / 房间"** (`Enter a Room` / `进入新的房间`, `Room Name` / `房间名称`, `Room Password` / `房间密码`, `Generate` / `随机生成`, generated prefix `room-xxxxxx`), while the brand name `VeilRoom` and existing i18n keys (`ui.enter_node`, `ui.node_name`, etc.) remain stable for compatibility
- Login and join-room password visibility buttons must follow `<label class="floating-label">` to preserve `input + .floating-label`. `#randomNodeBtn` reveals generated passwords. Keep legacy locked fields masked with the toggle hidden. New invitations use a separate redemption dialog. Never log, persist or screenshot real invitation fragments or QR codes.
- `server/server.js` uses ESM (`"type": "module"`), `ws@^8`, and `../shared/relay-crypto-core.js` (resolving `@noble/*` directly from `server/node_modules`), emitting `clientId` on `server-hello` and `s: member` on member lists (`a: 'l'`) for full PQ v3 / v2 parity with `worker/index.js`
- Global config available at `window.config = { wsAddress, debug }`
- Unit tests use Vitest (`tests/unit/*.test.js`); real-browser E2E checks live in `.agents/skills/verify-veilroom/`
