# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

NodeCrypt (`v2.1.0`) supports ephemeral encrypted chat, audio-only meetings and video calls. Browsers use `@noble/*` for hybrid peer and relay handshakes and Web Crypto for encoded media. The chat relay handles routing metadata and ciphertext. It has no access to plaintext chat, media keys or media content.

## Common Commands

Use Node 22. Build assets before launching the local Worker.

```bash
npm ci
npm run build
npm run dev
```

Run `npm run deploy` to publish a built Worker when deploying. To use the alternative Node.js relay instead, serve `dist/` separately and proxy WebSocket upgrades to the relay.

```bash
cd server && npm ci && node server.js
```

## Architecture

### Three-Tier Structure

```
SHARED (shared/)
  └── relay-crypto.js   # Full-stack PQ v3 relay signaling (ML-DSA-65 + X25519 + ML-KEM-768 + HKDF-SHA256 + AES-256-GCM)

CLIENT (client/js/)
  ├── crypto.pq.js      # Peer-to-peer PQ hybrid E2EE v2 (X25519 + ML-KEM-768, PBKDF2-SHA256, HKDF-SHA256, AES-256-GCM, Safety Number)
  ├── NodeCrypt.js      # Core protocol & WebSocket engine (imports ./crypto.pq.js and ../../shared/relay-crypto.js; routes ?r=<32-hex>)
  ├── main.js           # App bootstrap, module orchestration
  ├── ui.js             # UI rendering, forms, Safety Number & Security Architecture modals
  ├── chat.js           # Message handling & display
  ├── room.js           # Membership, /api/calls discovery and active room transitions
  ├── room-call.js      # Call membership, signaling, consent, devices and teardown
  ├── call-view.js      # Setup, controls and media tiles
  ├── call-meter.js     # Local speaking indicators
  ├── call-media.js     # Capabilities, codec selection and fresh track keys
  ├── call-frame-worker.js + call-frames.js  # Encoded frame AEAD and replay rejection
  ├── call-mesh.js      # Pairwise WebRTC, direct or relay-only
  ├── call-sfu.js       # Cloudflare Realtime publication and subscription
  └── util.*.js         # Utilities (i18n, theme, settings, file, emoji, etc.)

SERVER (two deployment options)
  ├── worker/index.js   # Cloudflare Workers + per-room sharded ChatRoom Durable Object (WebSocket Hibernation + auto-ping)
  ├── worker/calls.js   # Optional managed call APIs and short-lived access controls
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
   - `TLS 1.3 + ML-DSA-65 (FIPS 204) / X25519 + ML-KEM-768 (FIPS 203) / HKDF-SHA256 / AES-256-GCM` protects client-to-server signaling and carries only routing metadata and opaque E2EE ciphertexts; the relay server remains cryptographically zero-knowledge.
   - Legacy `elliptic`, `js-chacha20`, `aes-js`, and `js-sha256` are completely removed and banned by Gate D.
3. **Media protection** uses per-track AES-256-GCM over encoded WebRTC frames in every mode. Deliver random track keys through authenticated PQ peer envelopes. Keep key material out of SDP, API payloads, logs and chat history. Install transforms synchronously when transceivers are created. Reject unprotected or replayed frames. Rotate SFU publisher keys on membership changes.

### Room calls

- The initiator chooses connection and call type. Existing participants keep these settings until everyone hangs up. Audio-only limits are 12 on direct or TURN, 16 on SFU. Audio-only meetings have no video track or screen sharing. Video-capable limits are 4 on direct or TURN and 16 on SFU regardless of camera state.
- A chat join or invitation cannot start capture. Require explicit consent to disclose IPs on every direct join. Never fall back to direct if a managed transport fails. Unsupported media encryption must leave text chat available without enabling calls.
- Each mesh sender uploads one copy per peer even over TURN. SFU sends one upload per track and defaults to one speaker video plus all audio. In a ten-person audio meeting, each browser receives nine remote tracks.
- Stop capture and close peer connections on hangup, room switch, signaling loss, offline and page exit. Discard any late device grant after cancellation. Keep call signals and media out of chat history and persistent storage.

### Key Design Principles

- Separate encrypted room traffic from the managed media API. The latter verifies a site access code and handles negotiation metadata.
- Persist no messages, media, media keys or caller-entered codes. Durable Object identity keys, rotation state and service configuration have separate lifetimes.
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

Direct calls work with the Worker or standalone relay. On Workers, enable only the desired services with `CALL_ACCESS_CODE` plus `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` for TURN or `SFU_APP_ID` and `SFU_APP_SECRET` for SFU. Keep service secrets server-side. `GET /api/calls` advertises local configuration. Test actual media separately. Managed joins last up to 55 minutes each. Account-wide Realtime egress is shared between TURN and SFU. See [configuration](README_EN.md#optional-cloudflare-realtime-setup) and [cost and usage](README_EN.md#cost-and-usage).

### Operator usage dashboard

Serve the operator dashboard only at the root of `CALL_STATS_HOST` (a dedicated lowercase Custom Domain on the same Worker). Block the UI, dashboard-specific assets and usage API on the chat hostname. Authenticate same-origin `POST /api/calls/usage` with the separate `CALL_USAGE_CODE` bearer code. Never send the account's `CALL_ANALYTICS_TOKEN` to the browser. Scope it to Account Analytics Read for `CALL_ACCOUNT_ID`. Keep operator input in memory. The dashboard can refresh every 60 seconds. GraphQL results may be cached per isolate for up to 30 seconds.

- Use account-wide TURN and SFU egress for the cycle starting on `CALL_CYCLE_DAY` (UTC 1–31, default 1, clamped to month end). Keep estimated remaining free allowance distinct from headroom to `CALL_STOP_GB` (0–1,000 GB, default 900 with monitoring).
- Any monitoring configuration enables checks. Deny new TURN credentials and SFU sessions on missing or failed monitoring, or at the threshold. Zero pauses issuance. Preserve established sessions, direct calls and chat. Deployments without monitoring configuration keep their prior behavior.
- Treat GraphQL figures as operational estimates. Other account activity, data lag, sampling and transport overlap can affect usage. Do not promise a hard billing cap.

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
npm run verify:e2e -- --calls
npm run verify:e2e -- --voice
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
| Call consent, permissions, cancellation, room capacity and credential boundaries | `tests/unit/room-call.test.js`, `tests/unit/call-api.test.js` |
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
