# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

NodeCrypt (`v2.1.0`) supports ephemeral encrypted chat, audio-only meetings and video calls. Browsers use `@noble/*` for hybrid peer and relay handshakes and Web Crypto for encoded media. The relay handles routing metadata, authenticated meeting control and ciphertext. It has no access to plaintext chat, media keys or media content.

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
  ├── chat.js           # Message handling & display
  ├── room.js           # Membership, /api/calls discovery and active room transitions
  ├── room-call.js      # Call membership, signaling, consent, devices and teardown
  ├── call-view.js      # Policy, preflight, meeting layouts and controls
  ├── meeting-view-*.js # Device checks, gallery, members, templates and labels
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
  ├── worker/usage.js   # Shared Realtime egress and admission thresholds
  └── server/server.js  # Node.js 22 ESM WebSocket server (ws@^8, imports ../shared/relay-crypto-core.js)
```

### Security Model (Full-Stack Post-Quantum v2.1.0)

NodeCrypt strictly separates peer-to-peer content encryption from relay signaling, using audited `@noble/*` pure-JS cryptography on both layers:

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
- **Policy and admission.** Only the host can configure an idle room or start a meeting. Guests follow the authoritative meeting ID, revision, type and connection. The host client admits peers after the PQ handshake, automatically or by explicit approval. Reject stale requests, conflicting starts, excess seats and simultaneous presenters. Removing a caller must preserve chat. Hosts can request mute but cannot turn on another caller’s devices.
- **Transport choice.** For automatic mode, count the host and secured peers at startup. With both services available, prefer SFU at five voice participants or three video participants, TURN below those thresholds. Prefer the sole configured service if only one is available. With neither service, direct requires fresh IP disclosure consent. Managed failures never switch to direct. Limits are 12 voice or 4 video for direct/TURN, and 16 for SFU. Audio-only sessions exclude video and presentation tracks.
- **Media.** Keep the four roles `mic`, `camera`, `screen` and `system` independent. Install an authenticated transform for every active role. Respect listen-only, preview cancellation and one presenter. Quality adaptation uses loss, jitter, RTT, bitrate and frame data. Try ICE restart or SFU recovery within the selected transport. Stop devices on hangup, room switch, offline, page exit and signaling loss. Discard late grants.
- **Interaction.** Keep chat, file uploads, private recipients and Safety Number verification usable in meeting and compact layouts. Scope raised hands, reactions, live board strokes and caption delivery to active participants. Never replay old board events. Run optional blur on device with self-hosted MediaPipe resources. Use speech recognition only with explicit consent, `processLocally` and a ready language pack. Do not fall back to cloud recognition.

### Key Design Principles

- Separate encrypted room traffic from the managed media API. The host authorizes its room through encrypted signaling. HTTP endpoints require short-lived, per-member tickets scoped to the meeting, transport and current seat. Hide site credentials from ordinary participants.
- Persist no messages, media, media keys or caller-entered codes. Hibernation attachments retain bounded relay and meeting state per socket. Durable Object identity keys, rotation state and service configuration have separate lifetimes.
- Ephemeral forward secrecy via fresh per-session hybrid keys and zero message history
- Room-based cryptographic isolation via PBKDF2-SHA256 + HKDF-SHA256 key binding
- Out-of-band MITM verification via peer Safety Numbers (`X25519 + ML-KEM-768 · AES-256-GCM`)

## Build Configuration

- **Vite** builds client from `client/` (importing `../shared/relay-crypto.js`) to `dist/`
- **wrangler.toml** configures Cloudflare Workers with Durable Objects binding
- **Dockerfile** uses `node:22-alpine` builders + `alpine:3.21` runtime, copies `shared/` into both build stages and `/app/shared/`, includes `/app/server/package.json` (`"type": "module"`), and symlinks `/app/node_modules -> /app/server/node_modules`
- Manual chunk splitting: `crypto-libs` (`@noble/*` only)
- Source maps disabled for privacy

## Cloudflare Workers Specifics

- Entry: `worker/index.js`
- WebSocket upgrades are sharded per room via `?r=<32-hex>` into distinct `ChatRoom` Durable Object instances
- `ChatRoom` uses the **WebSocket Hibernation API** (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) with automatic ping/pong handling
- Static assets served from `dist/` via ASSETS binding
- Server identity key pair (`ML-DSA-65`) rotates automatically inside Durable Object storage

### Managed media setup

Direct calls work with the Worker or standalone relay. On Workers, enable only the desired services with `CALL_ACCESS_CODE` plus `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` for TURN or `SFU_APP_ID` and `SFU_APP_SECRET` for SFU. Keep service secrets server-side. `GET /api/calls` advertises local configuration. Test actual media separately. Managed tickets last up to 55 minutes. Check live membership on every media API request and verify SFU session ownership and subscription scope. Revoking a ticket does not recall a TURN credential already issued by the provider. Account-wide Realtime egress is shared between TURN and SFU. See [configuration](README_EN.md#optional-cloudflare-realtime-setup) and [cost and usage](README_EN.md#cost-and-usage).

### Operator usage dashboard

Serve the unlinked operator page on the main site at `/stats`. Authenticate same-origin `POST /stats/api/usage` with the distinct `CALL_USAGE_CODE` bearer code. Keep it in page memory. The legacy `CALL_STATS_HOST` is optional and the old host returns 410. Scope `CALL_ANALYTICS_TOKEN` to Account Analytics Read on `CALL_ACCOUNT_ID` and keep it server-side.

- Use shared TURN + SFU egress from the UTC `CALL_CYCLE_DAY` (1–31, default 1, clamped to month end). Cache at most 30 seconds per isolate. The dashboard refresh interval is 60 seconds. Browser alerts for 80% of the guard, projected overrun or daily anomalies require an open dashboard and notification permission.
- Check new managed issuance against `CALL_STOP_GB` (0–1,000, default 900). Zero pauses issuance. `CALL_VIDEO_STOP_GB` defaults to that threshold and cannot exceed it. A lower video threshold preserves voice headroom. Fail closed on unavailable or incomplete monitoring. Preserve established connections, text and explicit direct calls. Never promise a hard billing cap.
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
npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof
```

```bash
npm run verify:e2e -- --voice --calls
```

GitHub Actions CI (`.github/workflows/ci.yml`, Node 22 via `.nvmrc`) runs on `pull_request` and `push` to `main`: `npm ci`, `npm run verify:contract`, `npm run lint`, `npx eslint shared tests/unit/crypto.pq.test.js tests/unit/fileTransfer.test.js tests/unit/room.test.js tests/unit/worker.test.js`, `npm test`, `npm run build`, and `cd server && npm ci && node --check server.js`.

For full real-browser verification procedures and user-POV journeys (including `--url <deployed-url>`, `--ignore-cf-jsd`, and `--doctor-only`), use the project-local skill in `.agents/skills/verify-nodecrypt/SKILL.md` and its feature map in `.agents/skills/verify-nodecrypt/features/README.md`.

### Rule ↔ Gate Enforcement Table

| Engineering Invariant | Enforcing Gate / Test |
| --- | --- |
| `worker/index.js` only exports handler functions/classes (`default.fetch` + Durable Object/helper functions); constants live in `worker/utils.js` (workerd entrypoint safety) | `npm run verify:contract` — Gate A (`scripts/check-worker-contract.mjs`) |
| When `client/js/` imports async `fflate` (`deflate`/`inflate`), Worker CSP includes `worker-src 'self' blob:` while `script-src` excludes `'unsafe-inline'` and `blob:` | `npm run verify:contract` — Gate B (`scripts/check-worker-contract.mjs`), `tests/unit/worker.test.js`, `npm run verify:e2e` |
| Client file volume size fits inside Worker WS frame cap (`Math.ceil(DEFAULT_VOLUME_SIZE * 2.5) <= MAX_WS_MESSAGE_BYTES`) and multi-peer batches stay `<= 512 KB` | `npm run verify:contract` — Gate C (`scripts/check-worker-contract.mjs`), `tests/unit/fileTransfer.test.js` |
| Full-stack post-quantum enforced (`@noble/*` in `package.json`; `client/js/crypto.pq.js` imports `ml_kem768`/`x25519`/`gcm`/`hkdf`; `shared/relay-crypto.js` imports `ml_dsa65`/`ml_kem768`/`x25519`/`gcm`/`hkdf`/`sha256`; wired into `client/js/NodeCrypt.js` and `worker/index.js`) and legacy `elliptic` / `js-chacha20` / `aes-js` / `js-sha256` banned across `package.json`, `client/js/`, `worker/`, `shared/` | `npm run verify:contract` — Gate D (`scripts/check-worker-contract.mjs`) |
| Durable Object WebSocket Hibernation (`ChatRoom` defines `webSocketMessage`, `webSocketClose`, `webSocketError`; worker calls `acceptWebSocket` and `serializeAttachment`) and per-room sharding via `?r=<32-hex>` | `npm run verify:contract` — Gate E (`scripts/check-worker-contract.mjs`), `tests/unit/worker.test.js` |
| Durable Object cold-start serialized via `blockConcurrencyWhile`, WebSocket `Origin` checked, malformed handshakes/oversized frames rejected without logging secrets | `npm test` (`tests/unit/worker.test.js`) |
| End-to-end room join, PQ Safety Number parity (`checks.pqSafetyNumberParity`), encrypted messaging, small + multi-volume (350 KB random) file relay & SHA-256 download integrity with 0 app CSP/runtime errors (optional `--ignore-cf-jsd` for live CF Edge root-document inline script audit) | `npm run verify:e2e` (`.agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs`) |
| Host recovery, concurrent starts, capacity, presenter exclusivity and short-ticket revocation | `tests/unit/meeting.test.js`, `tests/unit/worker.test.js`, `tests/unit/call-api.test.js` |
| Call consent, device cancellation, independent tracks, ICE restart and subscription recovery | `tests/unit/room-call.test.js`, `tests/unit/call-network.test.js`, optional `tests/unit/call-mesh-browser.js` and `tests/unit/call-sfu-browser.js` |
| Operator authentication, UTC cycle and issuance guards | `tests/unit/usage.test.js`, `tests/unit/call-api.test.js` |
| Frame authenticity, replay rejection, wrong-key rejection and participant key rotation | `tests/unit/call-sfu-frames.test.js`, `npm run verify:e2e -- --calls`, optional local `tests/unit/call-sfu-browser.js` |
| Ten-person encrypted audio-only meeting | `npm run verify:e2e -- --voice` |
| Automated PR / `main` verification pipeline (contract gates, lint, unit tests, Vite build, standalone server syntax check) | `.github/workflows/ci.yml` |

## Development Notes

- Client is vanilla ES6+ JavaScript (no framework)
- Both peer-to-peer E2EE (`client/js/crypto.pq.js`) and relay signaling (`shared/relay-crypto.js`) use audited `@noble/*` pure-JS packages (`@noble/post-quantum`, `@noble/curves`, `@noble/ciphers`, `@noble/hashes`); `elliptic`, `js-chacha20`, `aes-js`, and `js-sha256` are banned
- HTML sanitization via DOMPurify
- User-facing terminology is unified on **"Room / 房间"** (`Enter a Room` / `进入新的房间`, `Room Name` / `房间名称`, `Room Password` / `房间密码`, `Generate Random Room` / `随机生成安全房间`, generated prefix `room-xxxxxx`), while the brand name `NodeCrypt` and existing i18n keys (`ui.enter_node`, `ui.node_name`, etc.) remain stable for compatibility
- Login & join-room modal password visibility toggles (`#togglePasswordBtn` / `#togglePasswordBtn-modal`, `.password-toggle-btn`) must be placed strictly **after** `<label class="floating-label">` to preserve `input + .floating-label` CSS animations; `#randomNodeBtn` auto-reveals generated passwords (`type="text"`), while share-link `readOnly` locked passwords stay masked (`type="password"`) with `.password-toggle-btn` hidden
- `server/server.js` uses ESM (`"type": "module"`), `ws@^8`, and `../shared/relay-crypto-core.js` (resolving `@noble/*` directly from `server/node_modules`), emitting `clientId` on `server-hello` and `s: member` on member lists (`a: 'l'`) for full PQ v3 / v2 parity with `worker/index.js`
- Global config available at `window.config = { wsAddress, debug }`
- Unit tests use Vitest (`tests/unit/*.test.js`); real-browser E2E checks live in `.agents/skills/verify-nodecrypt/`
