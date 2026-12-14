# NodeCrypt

🌐 **[简体中文 README](README.md)**

NodeCrypt (`v2.1.0`) is a zero-knowledge, ephemeral, **Full-Stack Post-Quantum End-to-End Encrypted (PQ-E2EE)** real-time chat room application. All key agreement, password key derivation, encryption, and decryption execute locally in the browser; the relay server (Cloudflare Workers + per-room sharded Durable Objects or self-hosted Node.js) blindly forwards routing metadata and opaque ciphertexts without storing history or accessing plaintext.

## Key Features

- **[Room calls](#room-calls)** support end-to-end encrypted voice, video and screen sharing. Direct and TURN support up to 12 audio-only or 4 video participants. SFU supports up to 16.
- **Full-Stack Post-Quantum Cryptography (v2.1.0)**:
  - **Peer-to-Peer E2EE (v2)**: Ephemeral `X25519 + ML-KEM-768 (FIPS 203)` hybrid key agreement, `PBKDF2-SHA256` (210,000 iterations) room password KDF, `HKDF-SHA256` transcript-bound directional keys, `AES-256-GCM` AEAD with anti-replay counters, and a **128-bit Safety Number** (`8 × 4` uppercase hex) for out-of-band MITM verification.
  - **Relay Signaling (v3)**: Replaces legacy `RSA-2048 / ECDH P-384 / AES-256-CBC` (removing `aes-js` and `js-sha256` entirely) with `shared/relay-crypto.js` using `ML-DSA-65 (FIPS 204)` server authentication, `X25519 + ML-KEM-768 (FIPS 203)` hybrid key agreement, `HKDF-SHA256`, and `AES-256-GCM`.
- **Per-Room Sharded Durable Objects & WebSocket Hibernation**: WebSocket upgrades route via `?r=<32-hex>` to isolated `ChatRoom` Durable Object shards instead of a single global instance, backed by Cloudflare WebSocket Hibernation (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) and auto-ping/pong so idle sockets hibernate cleanly.
- **Zero-Vulnerability Dependencies & GitHub Actions CI**: Both root and `server/` dependencies carry `0 vulnerabilities` (`server/` upgraded to ESM + `ws@^8`), guarded by a lightweight CI workflow (`.github/workflows/ci.yml`) on every PR and push to `main`.
- **No chat history** The server does not store messages. New members cannot read past messages. Durable Objects store relay identity keys and rotation state.
- **Multi-Room & 1-to-1 Private Chat**: Join multiple encrypted rooms simultaneously with unread badges; click a peer in `#member-list` to toggle encrypted 1-to-1 private messaging, or click the shield icon to verify their Safety Number without activating private mode.
- **Encrypted File Transfers**: Single-file and multi-file archive uploads compressed asynchronously with `fflate` Web Workers, split into **96 KB chunks** (`DEFAULT_VOLUME_SIZE`) to stay within the **512 KB WebSocket frame cap**, verified with **SHA-256** on download, and protected by a **50 MB per-transfer size guard** and WebSocket backpressure throttling.
- **Adaptive Image Paste**: Paste images directly into the composer (8 MB input limit), adaptively resized and encoded (WebP / JPEG) to fit within the `180 KB` data URL relay budget, encrypted end-to-end with lightbox preview.
- **Encrypted Share Links (`#r=&p=`)**: Selecting `Share` from the room menu encrypts the room name and password with AES-GCM into the URL fragment (`#r=...&p=...`, never sent to HTTP servers or logs); recipients receive pre-filled, `readOnly` locked credentials (with the password toggle hidden) and immediate URL scrubbing via `history.replaceState`.
- **One-Click Random Secure Room & Password Toggle**: Password visibility toggles on both the login card and join-room modal; clicking `Generate Random Room` fills a random `room-xxxxxx` name and 16-character strong password and automatically reveals the password input for immediate copying.
- **Live Connection Status & Clear Chat & Cache**: Real-time header status badge (`Connected` / `Connecting...` / `Reconnecting...` / `Disconnected`) plus one-click `Clear Chat & Cache` to purge in-memory messages and cached file transfers for the active room.
- **Strict CSP & Security Headers**: Cloudflare Worker enforces strict `Content-Security-Policy` (`script-src` excludes `'unsafe-inline'` and `blob:`, `worker-src 'self' blob:` supports `fflate` workers and same-origin media encryption workers), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Strict-Transport-Security`, WebSocket `Origin` enforcement, and `DOMPurify` HTML sanitization.

## Security Architecture (v2.1.0)

NodeCrypt strictly separates **peer-to-peer content encryption** from **zero-knowledge relay signaling**, with both layers built exclusively on audited `@noble/*` pure-JavaScript cryptography (`elliptic`, `js-chacha20`, `aes-js`, and `js-sha256` are completely removed and banned by Gate D):

### 1. Peer-to-Peer E2EE Layer (`client/js/crypto.pq.js`)

This layer protects chat, call signaling and media key distribution. Browsers encrypt media frames separately as described in [Room calls](#room-calls).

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
| Browser Native Crypto | Web Cryptography API (`AES-GCM` for share links and encoded media frames, plus CSPRNG) |
| Client & Safety | Vanilla ES6+, Vite, `fflate` (async Blob Workers), `DOMPurify`, `@dicebear/core` |
| Server Runtime | Cloudflare Workers + sharded Durable Objects (WebSocket Hibernation + auto-ping) or Node.js 22 ESM + `ws@^8` (`server/server.js`) |
| CI | GitHub Actions (`.github/workflows/ci.yml`, Node 22 via `.nvmrc`) |

## Room calls

**For a meeting of 7–10 people**, start an audio-only call. Direct P2P works without Realtime credentials if everyone accepts sharing their IP address with other callers. Prefer a configured SFU when participants have limited upstream bandwidth or want to hide their IPs from peers. Turning cameras off in a video call does not increase its capacity.

| Connection | Audio only | Audio and video | Media path and trade-offs |
| --- | ---: | ---: | --- |
| Direct P2P | 12 | 4 | Browsers send to each peer. [Cloudflare’s free STUN service](https://developers.cloudflare.com/realtime/turn/faq/) helps discover addresses. Callers may see one another's public IPs. Restrictive networks can block direct connections. |
| TURN relay | 12 | 4 | Each pair exchanges media through a relay. Peers see the relay address. The relay sees IPs and timing. Useful for small groups that need IP privacy or cannot connect directly. |
| SFU forwarding | 16 | 16 | Each publisher sends one copy of each track. Cloudflare forwards it to subscribers. Peers do not need to exchange IPs. The service sees connection and track metadata. Suitable for larger meetings. |

Limits include the initiator and apply to the call only. In a ten-person call each P2P or TURN client uploads nine copies of its audio. An SFU client uploads one. Actual capacity depends on devices, upload bandwidth and network conditions.

### Start or join

1. Enter the same chat room. The initiator opens **Room call** and chooses a connection and call type. Entering chat leaves the microphone and camera off.
2. Confirm IP disclosure each time you join a direct call. For TURN or SFU, enter the separate **call access code** provided by the site operator. Start or join the call and allow microphone access. Relay failures never trigger an automatic switch to direct mode.
3. Late joiners use the existing connection and call type. Audio-only calls have no video track, camera controls or screen sharing. To change types, have everyone hang up and start a new call.
4. Mute or collapse the gallery to keep chatting. Video calls start with the camera off by default. Screen sharing replaces the camera, which must be restarted manually afterward. SFU defaults to all audio and one speaker video, with optional gallery view.
5. Hanging up, switching rooms, going offline, losing signaling or leaving the page stops capture. Private chat selection affects messages only. Other eligible room members can join the call, including later arrivals.

### Encryption, privacy and compatibility

In every mode, browsers distribute independent random 256-bit sending track keys over the authenticated X25519 + ML-KEM-768 chat channel. In addition to WebRTC transport security, AES-256-GCM protects encoded frames, authenticates track context and required clear codec headers, and rejects replays using frame counters. SFU publishers rotate keys on membership changes. Use a strong room password and verify Safety Numbers over a trusted independent channel for sensitive calls.

NodeCrypt does not record calls or write media, media keys or user-entered access codes to files, chat history, browser storage or server databases. The operator sets the site's access code as a Worker Secret. OS paging, browser diagnostics and participant recordings are outside the application's control.

Use HTTPS (or localhost) and a current Chrome, Edge, Firefox or Safari with [WebRTC encoded transforms](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform) and the relevant codecs (Opus for audio, VP8 for video). Incompatible browsers retain chat. Calls never downgrade encryption. Screen sharing requires `getDisplayMedia`.

### Optional Cloudflare Realtime setup

Direct calls work on Workers, Docker and standalone Node.js deployments. This repository provides the TURN and SFU endpoints on Workers. Configure only the services you need via [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) on the target Worker.

| Secret | Source and purpose |
| --- | --- |
| `CALL_ACCESS_CODE` | Site-specific code shared by TURN and SFU. Generate a random 32–128 character value with a password manager using only ASCII letters, digits, underscores and hyphens. |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | The `uid` and `secret` returned when you [create a TURN key](https://developers.cloudflare.com/realtime/turn/generate-credentials/). |
| `SFU_APP_ID`, `SFU_APP_SECRET` | The App ID and App Secret from [SFU app setup](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/). |

Share only the access code privately with trusted callers. The site receives that code for verification. Never reuse a room password or service credential. Keep long-lived service credentials on the server and out of the client, invitations and Git. After deployment check the `relay` and `sfu` flags at `/api/calls`, then verify connectivity between two devices.

### Cost and usage

Direct P2P uses no Realtime media egress. [Cloudflare Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) includes 1,000 GB of monthly egress shared by TURN and SFU on the same account. Additional traffic costs $0.05 per GB. Workers and Durable Objects have separate quotas.

**Operator dashboard** Attach a dedicated [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) such as `stats.example.com` to the same Worker. Preserve existing chat hosts and routes. Open `https://stats.example.com/` and enter the independent operator code. View current-cycle usage, the remaining free allowance and daily TURN and SFU egress in UTC. Refresh manually or enable 60-second updates. The dashboard keeps the entered code in memory only.

The chat host exposes neither a dashboard link nor its API. Use `npm run build:docker` for Docker and standalone builds that omit the dashboard. The stats host rejects chat WebSockets. Configure the first four settings below on the target Worker. Store the operator code and API token as Secrets. The final two settings are optional.

| Setting | Value |
| --- | --- |
| `CALL_STATS_HOST` | Dedicated lowercase hostname, such as `stats.example.com`, without scheme, port or path. Use a different hostname from chat. |
| `CALL_ACCOUNT_ID` | Use the Cloudflare account ID that owns the Realtime resources. |
| `CALL_ANALYTICS_TOKEN` | Create an [Analytics API token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/) restricted to that account with `Account → Account Analytics → Read`. |
| `CALL_USAGE_CODE` | Generate an independent operator code using the same character rules as `CALL_ACCESS_CODE`. Use different values and keep the operator code private. |
| `CALL_CYCLE_DAY` | Match your billing cycle start day in UTC (1–31, default 1). Shorter months use the last available day. |
| `CALL_STOP_GB` | Threshold for new sessions, from 0 to 1,000 GB. Defaults to 900 with monitoring enabled. Set to 0 to pause issuance. |

**Admission control** Configuring any monitoring setting or threshold enables a usage check before issuing new TURN credentials or creating SFU sessions. The Worker rejects new requests at the threshold, on incomplete configuration or when usage is unavailable. Existing calls are not forcibly terminated. Text chat and direct calls remain available. Existing deployments without any monitoring settings or threshold retain their previous behavior.

At 875 GB used, 125 GB of the free allowance remains and 25 GB remains before the default threshold. This deployment can only restrict its own new sessions. Existing calls and other applications in the same account can continue to consume traffic. Cloudflare GraphQL statistics cover the entire account. Each Worker isolate caches results for up to 30 seconds. Delays, [sampling](https://developers.cloudflare.com/analytics/graphql-api/sampling/) or overlapping transport paths can affect estimates. Check your invoice for final charges.

TURN and SFU sessions end after 55 minutes per participant. Temporary credentials or session control tokens expire after one hour. The Worker limits bursts and supports an optional per-location limiter shown in `wrangler.toml`. Leave headroom for ongoing traffic. Keep the direct-only configuration to avoid Realtime overages from this deployment.

## Deployment

### Option 1: Cloudflare Workers (Recommended)

Requires Node.js 22+ and a Cloudflare account:

```bash
git clone https://github.com/Banezzz/NodeCrypt.git
cd NodeCrypt
npm ci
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

`server/server.js` runs as an ES module (`"type": "module"`) with `ws@^8` and `../shared/relay-crypto-core.js`, listening on `127.0.0.1:8088` for WebSocket upgrades (full PQ v3 relay signaling and `clientId` / `selfId` metadata parity with `worker/index.js`). Put Nginx or Caddy in front to serve `dist/` and proxy WebSocket upgrades to `127.0.0.1:8088`.

> Note: Outside `localhost`, browsers require **HTTPS / WSS** for Web Cryptography API (`crypto.subtle`) access. Always terminate TLS at your reverse proxy when self-hosting.

## Local Development & Verification

Use Node.js 22+ and build static assets before starting the development server.

```bash
npm ci
npm run build
npm run dev
```

Run these checks separately. The E2E harness starts its own isolated Wrangler instance and uses a local Chrome installation. Call tests use the default direct configuration with synthetic media.

```bash
npm run verify:contract
npm run lint
npm test
```

| Behavior | Run after building |
| --- | --- |
| Encrypted chat, Safety Numbers, file download hashes and CSP | `npm run verify:e2e` |
| Three-way audio/video, screen sharing and wrong-key rejection | `npm run verify:e2e -- --calls` |
| Ten-person audio-only meeting | `npm run verify:e2e -- --voice` |

The [browser verification guide](.agents/skills/verify-nodecrypt/SKILL.md) covers evidence directories, live CSP auditing and local SFU verification.

GitHub Actions CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml), using Node 22 via `.nvmrc`) runs on every `pull_request` and `push` to `main`: `npm run verify:contract`, `npm run lint`, ESLint on `shared/` and unit tests, `npm test`, `npm run build`, and `cd server && npm ci && node --check server.js`.

## Security Recommendations

- **Use strong room passwords**: Use `Generate Random Room` or a high-entropy room password and share it through a trusted channel.
- **Verify 128-bit Safety Numbers**: For sensitive conversations, click a peer's shield icon and compare the 8-group Safety Number out-of-band to detect active MITM attacks.
- **Use modern browsers over HTTPS**: Keep browsers up to date and serve production deployments strictly over HTTPS / WSS.

## Attribution, License & Disclaimer

- Maintained at [`Banezzz/NodeCrypt`](https://github.com/Banezzz/NodeCrypt), originally forked from [`@shuaiplus/NodeCrypt`](https://github.com/shuaiplus/NodeCrypt).
- License: **ISC**.
- Disclaimer: Provided for educational, privacy communication, and security research purposes. Users are responsible for complying with applicable laws and regulations.
