# NodeCrypt

🌐 **[简体中文 README](README.md)**

NodeCrypt (`v2.1.0`) is a zero-knowledge, ephemeral, **Full-Stack Post-Quantum End-to-End Encrypted (PQ-E2EE)** real-time chat room application. All key agreement, password key derivation, encryption, and decryption execute locally in the browser; the relay server (Cloudflare Workers + per-room sharded Durable Objects or self-hosted Node.js) blindly forwards routing metadata and opaque ciphertexts without storing history or accessing plaintext.

## Key Features

- **Full-Stack Post-Quantum Cryptography (v2.1.0)**:
  - **Peer-to-Peer E2EE (v2)**: Ephemeral `X25519 + ML-KEM-768 (FIPS 203)` hybrid key agreement, `PBKDF2-SHA256` (210,000 iterations) room password KDF, `HKDF-SHA256` transcript-bound directional keys, `AES-256-GCM` AEAD with anti-replay counters, and a **128-bit Safety Number** (`8 × 4` uppercase hex) for out-of-band MITM verification.
  - **Relay Signaling (v3)**: Replaces legacy `RSA-2048 / ECDH P-384 / AES-256-CBC` (removing `aes-js` and `js-sha256` entirely) with `shared/relay-crypto.js` using `ML-DSA-65 (FIPS 204)` server authentication, `X25519 + ML-KEM-768 (FIPS 203)` hybrid key agreement, `HKDF-SHA256`, and `AES-256-GCM`.
- **Per-Room Sharded Durable Objects & WebSocket Hibernation**: WebSocket upgrades route via `?r=<32-hex>` to isolated `ChatRoom` Durable Object shards instead of a single global instance, backed by Cloudflare WebSocket Hibernation (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) and auto-ping/pong so idle sockets hibernate cleanly.
- **Zero-Vulnerability Dependencies & GitHub Actions CI**: Both root and `server/` dependencies carry `0 vulnerabilities` (`server/` upgraded to ESM + `ws@^8`), guarded by a lightweight CI workflow (`.github/workflows/ci.yml`) on every PR and push to `main`.
- **Zero Storage & No History**: No database and no persistent message logs; rooms exist only in memory and vanish when empty, and newly joined peers cannot read past messages.
- **Multi-Room & 1-to-1 Private Chat**: Join multiple encrypted rooms simultaneously with unread badges; click a peer in `#member-list` to toggle encrypted 1-to-1 private messaging, or click the shield icon to verify their Safety Number without activating private mode.
- **Encrypted File Transfers**: Single-file and multi-file archive uploads compressed asynchronously with `fflate` Web Workers, split into **96 KB chunks** (`DEFAULT_VOLUME_SIZE`) to stay within the **512 KB WebSocket frame cap**, verified with **SHA-256** on download, and protected by a **50 MB per-transfer size guard** and WebSocket backpressure throttling.
- **Adaptive Image Paste**: Paste images directly into the composer (8 MB input limit), adaptively resized and encoded (WebP / JPEG) to fit within the `180 KB` data URL relay budget, encrypted end-to-end with lightbox preview.
- **Encrypted Share Links (`#r=&p=`)**: Selecting `Share` from the room menu encrypts the room name and password with AES-GCM into the URL fragment (`#r=...&p=...`, never sent to HTTP servers or logs); recipients receive pre-filled, `readOnly` locked credentials (with the password toggle hidden) and immediate URL scrubbing via `history.replaceState`.
- **One-Click Random Secure Room & Password Toggle**: Password visibility toggles on both the login card and join-room modal; clicking `Generate Random Room` fills a random `room-xxxxxx` name and 16-character strong password and automatically reveals the password input for immediate copying.
- **Live Connection Status & Clear Chat & Cache**: Real-time header status badge (`Connected` / `Connecting...` / `Reconnecting...` / `Disconnected`) plus one-click `Clear Chat & Cache` to purge in-memory messages and cached file transfers for the active room.
- **Strict CSP & Security Headers**: Cloudflare Worker enforces strict `Content-Security-Policy` (`script-src` excludes `'unsafe-inline'` and `blob:`, `worker-src 'self' blob:` scoped for `fflate` workers), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Strict-Transport-Security`, WebSocket `Origin` enforcement, and `DOMPurify` HTML sanitization.

## Security Architecture (v2.1.0)

NodeCrypt strictly separates **peer-to-peer content encryption** from **zero-knowledge relay signaling**, with both layers built exclusively on audited `@noble/*` pure-JavaScript cryptography (`elliptic`, `js-chacha20`, `aes-js`, and `js-sha256` are completely removed and banned by Gate D):

### 1. Peer-to-Peer E2EE Layer (`client/js/crypto.pq.js`)

All user content is protected at this layer:

- **Hybrid Key Agreement**: Deterministic role assignment via relay-assigned `clientId` pairs an ephemeral `X25519` (RFC 7748) exchange with `ML-KEM-768` (FIPS 203), defending against both classical and harvest-now-decrypt-later (HNDL) quantum adversaries.
- **Room Password KDF**: `PBKDF2-SHA256` (210,000 iterations, salted with the room hash) derives room-isolated key material; the relay server never sees room passwords, and peers with different passwords remain cryptographically isolated.
- **Transcript-Bound Key Schedule**: `HKDF-SHA256` binds `(X25519_SS || ML-KEM-768_SS || PBKDF2_RoomKey)` and the length-prefixed handshake transcript (room hash, peer IDs, ephemeral public keys, and KEM ciphertext) into independent directional keys (`nc-v2-i2r` / `nc-v2-r2i`) and a **128-bit Safety Number** (`8 × 4` uppercase hex groups).
- **Authenticated Encryption & Anti-Replay**: All public messages, private chats, inline images, and file volumes use `AES-256-GCM` AEAD (NIST SP 800-38D) with random-prefix + 64-bit monotonic counter IVs, sender/recipient/sequence AAD binding, and strict directional anti-replay verification.

### 2. Zero-Knowledge Relay Signaling Layer (`shared/relay-crypto.js`, PQ v3)

Shared across `worker/index.js`, `server/server.js`, and `client/js/NodeCrypt.js`:

- Runs over `TLS 1.3` (WSS in production) with `ML-DSA-65` (FIPS 204) post-quantum server authentication, `X25519 + ML-KEM-768` (FIPS 203) hybrid client-server key agreement, `HKDF-SHA256` key derivation, and `AES-256-GCM` authenticated signaling transport.
- Cloudflare Workers shard WebSocket upgrades per room via `?r=<32-hex>` into isolated `ChatRoom` Durable Objects running the WebSocket Hibernation API (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) with automatic ping/pong handling.
- Carries only hashed room identifiers, peer routing metadata, and opaque peer-to-peer PQ-E2EE ciphertexts; the relay server never observes plaintext usernames, passwords, messages, images, or files.

### Handshake & Encryption Flow

```mermaid
sequenceDiagram
    participant A as Client A (Initiator)
    participant S as Zero-Knowledge Relay (?r=<32-hex> shard)
    participant B as Client B (Responder)

    Note over A,B: PQ v3 Relay Signaling: TLS 1.3 + ML-DSA-65 / X25519 + ML-KEM-768 / HKDF-SHA256 / AES-256-GCM
    A->>S: WSS Connect (?r=<32-hex>) + Hybrid Handshake (verify ML-DSA-65 signature)
    S-->>A: Assign clientId + establish AES-256-GCM signaling channel
    B->>S: WSS Connect (?r=<32-hex>) + Hybrid Handshake (verify ML-DSA-65 signature)
    S-->>B: Assign clientId + establish AES-256-GCM signaling channel

    A->>S: Join Room (SHA-256 room hash only)
    B->>S: Join Room (SHA-256 room hash only)
    S-->>A: Encrypted member ID list (with selfId)
    S-->>B: Encrypted member ID list (with selfId)

    Note over A,B: PQ-E2EE v2 Layer: Derive room key locally via PBKDF2-SHA256 (210k)
    Note over A: Deterministic role (A.id < B.id): generate ephemeral X25519 + ML-KEM-768 keys
    A->>S: pq-init (X25519 public key + ML-KEM-768 public key)
    S-->>B: Blind relay pq-init
    Note over B: Compute X25519 ECDH + ML-KEM-768 encapsulation
    B->>S: pq-resp (X25519 public key + ML-KEM-768 ciphertext)
    S-->>A: Blind relay pq-resp

    Note over A,B: HKDF-SHA256(hybrid secrets + room key + handshake transcript)
    Note over A,B: Derive directional AES-256-GCM keys + 128-bit Safety Number (8 × 4 hex)
    A->>S: AES-256-GCM ciphertext (username / message / image / 96 KB file chunk)
    S-->>B: Blind relay E2EE ciphertext (server cannot decrypt)
    Note over B: Verify anti-replay counter & GCM tag, then decrypt
```

### Cryptographic & Tech Stack

| Layer | Implementation |
| --- | --- |
| Peer-to-Peer E2EE (v2) | `@noble/post-quantum` (`ML-KEM-768`), `@noble/curves` (`X25519`), `@noble/ciphers` (`AES-256-GCM`), `@noble/hashes` (`HKDF-SHA256`, `PBKDF2-SHA256`, `SHA-256`) |
| Relay Signaling (v3, `shared/relay-crypto.js`) | `@noble/post-quantum` (`ML-DSA-65`, `ML-KEM-768`), `@noble/curves` (`X25519`), `@noble/ciphers` (`AES-256-GCM`), `@noble/hashes` (`HKDF-SHA256`, `SHA-256`) |
| Browser Native Crypto | Web Cryptography API (share-link `AES-GCM` and CSPRNG) |
| Client & Safety | Vanilla ES6+, Vite, `fflate` (async Blob Workers), `DOMPurify`, `@dicebear/core` |
| Server Runtime | Cloudflare Workers + sharded Durable Objects (WebSocket Hibernation + auto-ping) or Node.js 22 ESM + `ws@^8` (`server/server.js`) |
| CI | GitHub Actions (`.github/workflows/ci.yml`, Node 22 via `.nvmrc`) |

## Room calls

Open **Room call** and explicitly start or join. Calls start with audio by default. Mute, toggle the camera, share a screen, or collapse the gallery while chatting. Screen sharing replaces the camera. Restart the camera manually after sharing. Switching rooms, leaving, losing signaling or leaving the page stops capture. Anyone who joins the room may join its call, including late arrivals. For sensitive calls, use a strong room password and verify Safety Numbers over a trusted channel.

| Mode | Limit | Connectivity and cost |
| --- | ---: | --- |
| Direct P2P | 4 | Works on Workers, Docker and static clients without Realtime keys. Each join requires explicit consent to expose your public IP to other callers. Uses free Cloudflare STUN and may fail on restrictive networks. |
| TURN | 4 | Forces relay-only connections to hide IPs from peers. The relay sees IPs and timing. No automatic direct fallback. |
| SFU | 16 | Cloudflare forwards encrypted media. Receive one speaker video plus all audio by default or switch to gallery mode. The SFU sees connection and track metadata. |

**Encryption and storage**　Every mode encrypts encoded frames on top of WebRTC. Each outgoing track uses a fresh random 256-bit key distributed over the authenticated chat channel established with X25519 + ML-KEM-768. AES-256-GCM binds the track context and necessary clear Opus/VP8 packetizer headers. Receivers reject replayed frame counters. SFU publishers rotate keys on membership changes. NodeCrypt does not record calls or write media, call keys or access codes to files, chat history, browser storage or a server database. OS paging, browser diagnostics and participant recordings are outside the application's control.

Use HTTPS (or localhost) and a current Chrome, Edge, Firefox or Safari with [WebRTC encoded transforms](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform), Opus and VP8. Incompatible browsers retain text chat. Calls never downgrade encryption. Screen sharing requires `getDisplayMedia`.

### Optional Cloudflare Realtime setup

TURN and SFU are disabled by default. Set the following Worker Secrets to opt in. Keep long-lived service credentials on the Worker and out of the repository and static client.

- Generate a site-specific `CALL_ACCESS_CODE` with `openssl rand -hex 32` and share it privately with trusted callers. The site receives this code for verification. Never reuse a room password.
- TURN requires `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`. See [TURN credentials](https://developers.cloudflare.com/realtime/turn/generate-credentials/).
- SFU requires `SFU_APP_ID` and `SFU_APP_SECRET`. See [SFU connection patterns](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/).

Check `/api/calls` for enabled transports. Managed calls end after 55 minutes. TURN credentials and SFU control tokens expire after one hour. The Worker limits bursts and supports an optional per-location limiter shown in `wrangler.toml`. These limits cannot guarantee a zero bill. [Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) includes 1,000 GB of monthly egress shared between TURN and SFU, then $0.05/GB. Keep the default configuration to avoid Realtime overages. Workers and Durable Objects have separate quotas.

With default settings, run `npm run build` followed by `npm run verify:e2e -- --calls` for a local three-party call and wrong-key rejection test with synthetic sources.

## Deployment

### Option 1: Cloudflare Workers (Recommended)

Requires Node.js 22+ and a Cloudflare account:

```bash
git clone https://github.com/Banezzz/NodeCrypt.git
cd NodeCrypt
npm install
npm run build
npm run deploy
```

> Note: `wrangler.toml` binds static `ASSETS` and the `ChatRoom` Durable Object with `workers_dev = false` by default for custom-domain setups. Attach your custom domain/route or set `workers_dev = true` as needed.

You can also deploy continuously via **Cloudflare Workers Builds (GitHub integration)**:

1. Fork or connect `Banezzz/NodeCrypt` in the Cloudflare Workers dashboard (*Import from GitHub*).
2. Set the build command to `npm run build` and the deploy command to `npm run deploy`.
3. Attach a custom domain with HTTPS enabled (Cloudflare serves TLS 1.3 automatically).

### Option 2: Docker or Self-Hosted Node.js (`server/server.js`)

**Build and run with Docker (`node:22-alpine` builders + `alpine:3.21` minimal runtime, bundling `shared/`):**

```bash
git clone https://github.com/Banezzz/NodeCrypt.git
cd NodeCrypt
docker build -t nodecrypt .
docker run -d --name nodecrypt -p 8080:80 nodecrypt
```

**Standalone Node.js relay server (Node.js 22+ ESM):**

```bash
npm ci
npm run build
cd server && npm ci && node server.js
```

`server/server.js` runs as an ES module (`"type": "module"`) with `ws@^8` and `../shared/relay-crypto.js`, listening on `127.0.0.1:8088` for WebSocket upgrades (full PQ v3 relay signaling and `clientId` / `selfId` metadata parity with `worker/index.js`). Put Nginx or Caddy in front to serve `dist/` and proxy WebSocket upgrades to `127.0.0.1:8088`.

> Note: Outside `localhost`, browsers require **HTTPS / WSS** for Web Cryptography API (`crypto.subtle`) access. Always terminate TLS at your reverse proxy when self-hosting.

## Local Development & Verification

Requires Node.js 22+:

```bash
# Install dependencies
npm install

# Build client assets and launch local Cloudflare Workers + Durable Objects dev server
npm run build
npm run dev

# Unit test suite (Vitest + happy-dom)
npm test

# Static Worker/Client contract gates (Gates A–E: workerd exports, CSP blob workers,
# chunk cap, full-stack PQ & deprecated crypto ban, DO Hibernation & per-room sharding)
npm run verify:contract

# Real two-peer headless Chrome E2E verification (Doctor/CSP, PQ Safety Number parity & modal,
# encrypted messaging, and 2 KB + 350 KB multi-volume file SHA-256 integrity)
npm run build && npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof

# For live Cloudflare deployments where Bot Fight Mode / JS Detections injects a root-document
# inline script blocked by CSP, pass --ignore-cf-jsd (strictly filters root origin inline
# script-src/script-src-elem violations only, and logs them in report.json for auditability)
npm run verify:e2e -- --url https://privacy.curvlabs.xyz --ignore-cf-jsd --evidence-dir /tmp/verify-live-proof

# Lint
npm run lint
```

GitHub Actions CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml), using Node 22 via `.nvmrc`) runs on every `pull_request` and `push` to `main`: `npm run verify:contract`, `npm run lint`, ESLint on `shared/` and unit tests, `npm test`, `npm run build`, and `cd server && npm ci && node --check server.js`.

## Security Recommendations

- **Use strong room passwords**: Use `Generate Random Room` or a high-entropy room password and share it through a trusted channel.
- **Verify 128-bit Safety Numbers**: For sensitive conversations, click a peer's shield icon and compare the 8-group Safety Number out-of-band to detect active MITM attacks.
- **Use modern browsers over HTTPS**: Keep browsers up to date and serve production deployments strictly over HTTPS / WSS.

## Attribution, License & Disclaimer

- Maintained at [`Banezzz/NodeCrypt`](https://github.com/Banezzz/NodeCrypt), originally forked from [`@shuaiplus/NodeCrypt`](https://github.com/shuaiplus/NodeCrypt).
- License: **ISC**.
- Disclaimer: Provided for educational, privacy communication, and security research purposes. Users are responsible for complying with applicable laws and regulations.
