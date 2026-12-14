# NodeCrypt

🌐 **[简体中文 README](README.md)**

NodeCrypt (`v2.1.0`) offers ephemeral encrypted rooms for messages, private chat, images, files and host-led audio and video meetings. Browsers protect content with hybrid post-quantum key agreement. The relay manages routing and meeting controls without receiving readable chat, media keys or plaintext media.

## Key Features

- **[Room calls](#room-calls)** Each room supports one active meeting at a time. The host sets the connection policy and permissions. Participants share those settings and can use device checks, listen-only mode, independent screen sharing, a live whiteboard, local captions and background blur.
- **Full-Stack Post-Quantum Cryptography (v2.1.0)**:
  - **Peer-to-Peer E2EE (v2)**: Ephemeral `X25519 + ML-KEM-768 (FIPS 203)` hybrid key agreement, `PBKDF2-SHA256` (210,000 iterations) room password KDF, `HKDF-SHA256` transcript-bound directional keys, `AES-256-GCM` AEAD with anti-replay counters, and a **128-bit Safety Number** (`8 × 4` uppercase hex) for out-of-band MITM verification.
  - **Relay Signaling (v3)**: Replaces legacy `RSA-2048 / ECDH P-384 / AES-256-CBC` (removing `aes-js` and `js-sha256` entirely) with `shared/relay-crypto.js` using `ML-DSA-65 (FIPS 204)` server authentication, `X25519 + ML-KEM-768 (FIPS 203)` hybrid key agreement, `HKDF-SHA256`, and `AES-256-GCM`.
- **Per-Room Sharded Durable Objects & WebSocket Hibernation**: WebSocket upgrades route via `?r=<32-hex>` to isolated `ChatRoom` Durable Object shards instead of a single global instance, backed by Cloudflare WebSocket Hibernation (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) and auto-ping/pong so idle sockets hibernate cleanly.
- **Continuous integration** [GitHub Actions](.github/workflows/ci.yml) runs contract checks, lint, Vitest, a Vite build and standalone server verification on PRs and pushes to `main`.
- **No chat history** The server does not store messages. New members cannot read past messages. Durable Objects store relay identity keys and rotation state.
- **Multi-Room & 1-to-1 Private Chat**: Join multiple encrypted rooms simultaneously with unread badges; click a peer in `#member-list` to toggle encrypted 1-to-1 private messaging, or click the shield icon to verify their Safety Number without activating private mode.
- **Encrypted File Transfers**: Single-file and multi-file archive uploads compressed asynchronously with `fflate` Web Workers, split into **96 KB chunks** (`DEFAULT_VOLUME_SIZE`) to stay within the **512 KB WebSocket frame cap**, verified with **SHA-256** on download, and protected by a **50 MB per-transfer size guard** and WebSocket backpressure throttling.
- **Adaptive Image Paste**: Paste images directly into the composer (8 MB input limit), adaptively resized and encoded (WebP / JPEG) to fit within the `180 KB` data URL relay budget, encrypted end-to-end with lightbox preview.
- **[Invitations and message lifetime](#invitations-and-message-lifetime)** Generate QR codes locally, limit redemption, revoke invitations, expire messages and exit all rooms quickly.
- **One-Click Random Secure Room & Password Toggle**: Password visibility toggles on both the login card and join-room modal; clicking `Generate Random Room` fills a random `room-xxxxxx` name and 16-character strong password and automatically reveals the password input for immediate copying.
- **Live Connection Status & Clear Chat & Cache**: Real-time header status badge (`Connected` / `Connecting...` / `Reconnecting...` / `Disconnected`) plus one-click `Clear Chat & Cache` to purge in-memory messages and cached file transfers for the active room.
- **Strict CSP & Security Headers**: Cloudflare Worker enforces strict `Content-Security-Policy` (`script-src` excludes `'unsafe-inline'` and `blob:`, `worker-src 'self' blob:` supports `fflate` workers and same-origin media encryption workers), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Strict-Transport-Security`, WebSocket `Origin` enforcement, and `DOMPurify` HTML sanitization.

## Security Architecture (v2.1.0)

NodeCrypt separates end-to-end content protection from the encrypted client-to-relay channel. Both use `@noble/*` for hybrid key agreement.

### 1. Peer-to-Peer E2EE Layer (`client/js/crypto.pq.js`)

This layer protects chat, peer-to-peer call signaling and media key distribution. Browsers encrypt media frames separately as described in [Room calls](#room-calls).

- **Hybrid Key Agreement**: Deterministic role assignment via relay-assigned `clientId` pairs an ephemeral `X25519` (RFC 7748) exchange with `ML-KEM-768` (FIPS 203), defending against both classical and harvest-now-decrypt-later (HNDL) quantum adversaries.
- **Room Password KDF**: `PBKDF2-SHA256` (210,000 iterations, salted with the room hash) derives room-isolated key material; the relay server never sees room passwords, and peers with different passwords remain cryptographically isolated.
- **Transcript-Bound Key Schedule**: `HKDF-SHA256` binds `(X25519_SS || ML-KEM-768_SS || PBKDF2_RoomKey)` and the length-prefixed handshake transcript (room hash, peer IDs, ephemeral public keys, and KEM ciphertext) into independent directional keys (`nc-v2-i2r` / `nc-v2-r2i`) and a **128-bit Safety Number** (`8 × 4` uppercase hex groups).
- **Authenticated Encryption & Anti-Replay**: All public messages, private chats, inline images, and file volumes use `AES-256-GCM` AEAD (NIST SP 800-38D) with random-prefix + 64-bit monotonic counter IVs, sender/recipient/sequence AAD binding, and strict directional anti-replay verification.

### 2. Relay Signaling Layer (`shared/relay-crypto.js`, PQ v3)

Shared across `worker/index.js`, `server/server.js`, and `client/js/NodeCrypt.js`:

- Runs over `TLS 1.3` (WSS in production) with `ML-DSA-65` (FIPS 204) post-quantum server authentication, `X25519 + ML-KEM-768` (FIPS 203) hybrid client-server key agreement, `HKDF-SHA256` key derivation, and `AES-256-GCM` authenticated signaling transport.
- Cloudflare Workers shard WebSocket upgrades per room via `?r=<32-hex>` into isolated `ChatRoom` Durable Objects running the WebSocket Hibernation API (`acceptWebSocket`, `serializeAttachment`, `webSocketMessage`, `webSocketClose`, `webSocketError`) with automatic ping/pong handling.
- The relay routes ciphertext by room hash and opaque member ID. It processes host, policy, admission, presenter and authorization metadata without learning plaintext usernames, room passwords or media keys.

### Handshake & Encryption Flow

```mermaid
sequenceDiagram
    participant A as Client A (Initiator)
    participant S as Relay (?r=<32-hex> shard)
    participant B as Client B (Responder)

    Note over A,B: PQ v3 Relay Signaling: TLS 1.3 + ML-DSA-65 / X25519 + ML-KEM-768 / HKDF-SHA256 / AES-256-GCM
    A->>S: WSS Connect (?r=<32-hex>) + Hybrid Handshake (verify ML-DSA-65 signature)
    S-->>A: Assign clientId + establish AES-256-GCM signaling channel
    B->>S: WSS Connect (?r=<32-hex>) + Hybrid Handshake (verify ML-DSA-65 signature)
    S-->>B: Assign clientId + establish AES-256-GCM signaling channel

    A->>S: Join Room (room hash and creation policy)
    B->>S: Join Room (room hash)
    S-->>A: Encrypted member ID list (with selfId)
    S-->>B: Encrypted member ID list (with selfId)
    Note over A,B: Relay synchronizes one meeting state, using the first host’s policy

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

**For a meeting of 7–10 people**, the host can choose an audio-only meeting and SFU in the new-room settings. Direct P2P works without Realtime credentials if everyone accepts sharing their IP address with other callers. Prefer a configured SFU when participants have limited upstream bandwidth or want to hide their IPs from peers. Turning cameras off in a video call does not increase its capacity.

| Connection | Audio only | Audio and video | Media path and trade-offs |
| --- | ---: | ---: | --- |
| Direct P2P | 12 | 4 | Browsers send to each peer. [Cloudflare’s free STUN service](https://developers.cloudflare.com/realtime/turn/faq/) helps discover addresses. Callers may see one another's public IPs. Restrictive networks can block direct connections. |
| TURN relay | 12 | 4 | Each pair exchanges media through a relay. Peers see the relay address. The relay sees IPs and timing. Useful for small groups that need IP privacy or cannot connect directly. |
| SFU forwarding | 16 | 16 | Each publisher uploads one copy of each track. Cloudflare forwards it to subscribers. Peers do not need to exchange IPs. The service sees connection and track metadata. Suitable for larger meetings. |

Limits include the initiator and apply to the call only. In a ten-person call each P2P or TURN client uploads nine copies of its audio. An SFU client uploads one. Actual capacity depends on devices, upload bandwidth and network conditions.

### Start or join

1. **Create a room.** The first meeting-capable client to enter an empty room becomes host. The host sets the room type, connection, default mute, admission, sharing permissions, dual presentations and message lifetime. Existing rooms use the host's policy. Save changes before starting a call.
2. **Start a meeting.** The host and admitted members can start or join the same meeting. Chat-only rooms have no calls. Public deployments require no extra call code. On restricted deployments, the host first authorizes managed calls with a separate site code. The browser uses the room password for local cryptography only. It does not authorize spending.
3. **Join.** After the encrypted handshake, the host client automatically admits peers or asks the host to approve them. Joining chat does not start capture. Test devices, join muted or listen without microphone access. Direct connections require explicit consent to possible IP exposure on every join.
4. **Manage.** The host can lock the meeting, request a mute, remove participants, transfer the role or end the call for everyone. A mute request requires the recipient's agreement. Locking, denying or removing a participant does not remove them from chat.
5. **Leave.** An admitted member can take over after an explicit host departure. A disconnected host can recover within 20 seconds using a one-time proof held in the same page's memory. Reloading or closing the page loses that proof. The relay handles succession on the next synchronization after the grace period. Empty rooms lose their settings.

**Automatic selection** uses the size of the connected group with completed encrypted handshakes, including the initiator. When both managed services are available, calls favor SFU from five people for voice or three for video, and TURN below those sizes. A single configured service is preferred if available. Without either service, direct connections are available. A running meeting keeps its mode. For a large group joining later, choose SFU when creating the room.

### Invitations and message lifetime

- Open invitations from the room menu or meeting toolbar. The host can invite people to chat or to the matching voice/video preflight, choose default mute and optional password inclusion, set a ten-minute or one-hour lifetime and limit redemption to one use. Guests can share the room name only. QR generation runs locally.
- Each new host invitation replaces the previous one. Confirm with a nickname to redeem. Supply the room password separately if omitted. One use applies at redemption even if the meeting is never joined. Revocation, replacement, expiry or an empty room cannot recall a password already received or prevent manual entry. An invitation grants neither host privileges nor automatic approval.
- The `#invite=` fragment contains decryption material. A timed invitation also needs a relay-held share returned at redemption. Treat the complete URL, QR code and clipboard contents as sensitive. Legacy `#r=…&p=…` links still work.
- The host can turn automatic expiry off, clear after reading (10 or 60 seconds), clear after sending (5 or 30 minutes), or clear on meeting departure. Each client uses its own visibility and clock. No read receipts are sent. Background tabs and in-progress file transfers do not start read timers. Browser suspension can delay cleanup. Expiry removes local messages, associated in-memory transfers and previews. It cannot erase downloads, copies or material retained elsewhere.

### During a meeting

- **Layouts and chat.** Switch between gallery, speaker and presentation layouts, pin, zoom or go full screen. Use the chat sidebar for messages, images, files and private chats. Open system picture-in-picture from the meeting tools when supported, or minimize the meeting. Adjust each participant's local playback volume independently.
- **Screen sharing.** One person presents by default. The host may allow two simultaneous presenters. Switch between them, keep the camera on independently and choose a document, slides or motion preset. Confirm each new or replacement source. Include audio only when explicitly enabled and supported. Local redaction masks hide selected regions before sending. If masking fails, the protected source must stop. Annotations and the laser pointer do not redact content. NodeCrypt suppresses its own chat notifications during sharing. Check other applications separately.
- **Collaboration.** Raise a hand, react, draw on the board, or use the laser pointer, pen, arrows and ellipses on a presentation. Board history is not replayed. With 3–16 participants including the host, the host can open an anonymous poll with 2–6 options. Everyone must vote or abstain to reveal totals. A roster or host change or a three-minute timeout cancels the round. Pairwise masks protect individual choices, but collusion or unanimous results can reveal them.
- **Devices and network.** Choose input, output and camera devices where supported. Diagnostics show latency, jitter, loss, bitrate and available video dimensions and frame rates. Choose auto, low, standard or high quality. Voice takes priority on weak links. Leaving, switching rooms, going offline or losing signaling stops capture.
- **Local audio.** RNNoise denoising is optional. Muted-speech reminders are off by default. Opting in keeps a local microphone meter active while the outgoing audio track remains disabled. Switching reminders off withdraws consent. Check device settings if input is silent or disconnected.
- **Video effects and captions.** Choose light or strong blur, a local JPG, PNG or WebP background up to 6 MB, and auto framing. Processing loads self-hosted MediaPipe resources on demand (approximately 11 MB of WASM). The image file stays local. Participants see the composite. Segmentation can make mistakes, so check the preview. A failed effect stops video. Captions require `SpeechRecognition.processLocally` and an available language pack. Only the user's microphone is transcribed, with encrypted live captions sent to meeting participants and no cloud fallback.
- **Privacy and shortcuts.** Open Privacy with `Alt+P` to inspect IP exposure, media and capture states. Defaults are `Alt+A` mute, `Alt+V` camera, `Alt+S` share, `Alt+H` hand and `Alt+C` chat. Customize them in Privacy. Ordinary shortcuts skip inputs and dialogs. `Alt+Shift+X` exits all rooms on this page, stops capture, disconnects and discards messages and drafts. Browser or OS shortcuts may take precedence.
- **Installation.** Use the browser menu to install or add the site to the home screen where supported. The PWA uses an app manifest without an offline content cache. Communication requires a network connection.

### Encryption, privacy and compatibility

In every mode, browsers distribute independent random 256-bit sending track keys over the authenticated X25519 + ML-KEM-768 chat channel. In addition to WebRTC transport security, AES-256-GCM protects encoded frames, authenticates track context and required clear codec headers, and rejects replays using frame counters. SFU publishers rotate keys on membership changes. Use a strong room password and verify Safety Numbers over a trusted independent channel for sensitive calls.

NodeCrypt does not record calls or persist media, media keys, captions, board strokes, annotations, ballots or user-entered operator passwords. Explicit downloads and clipboard copies can remain on devices. Preferences including shortcuts can persist in browser storage. The operator configures service secrets. During hibernation, Durable Object WebSocket attachments retain necessary relay state, the host recovery digest and the server-side share of a timed invitation. They do not contain the full invitation or room password. OS paging, browser diagnostics and participant recordings are outside the application's control.

Use HTTPS (or localhost) and a current Chrome, Edge, Firefox or Safari with [WebRTC encoded transforms](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform) and the relevant codecs (Opus for audio, VP8 for video). Incompatible browsers retain chat. Calls never downgrade encryption. Screen sharing requires `getDisplayMedia`.

### Optional Cloudflare Realtime setup

Direct calls work on Workers, Docker and standalone Node.js without managed credentials. This repository implements TURN and SFU endpoints on Workers. Enable only the services you need and store credentials in [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

| Setting | Source and purpose |
| --- | --- |
| `CALL_HOST_ACCESS` | Restricted by default. Set to `public` to authorize all hosts and let admitted members start meetings under their room policy. Anyone can create a room and consume your allowance. A site access code is optional in public mode. |
| `CALL_ACCESS_CODE` | In restricted mode, share privately with trusted hosts. Generate a random 32–128 character value with a password manager using only ASCII letters, digits, underscores and hyphens. |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | The `uid` and `secret` returned when you [create a TURN key](https://developers.cloudflare.com/realtime/turn/generate-credentials/). |
| `SFU_APP_ID`, `SFU_APP_SECRET` | The App ID and App Secret from [SFU app setup](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/). |

[The hosted instance](https://privacy.curvlabs.xyz/) uses public access. New deployments default to restricted access. Both policies require admission and short-lived, member-, meeting- and transport-scoped tickets. Each managed join lasts up to 55 minutes. Leaving or removal revokes site authorization for that ticket. Already issued TURN credentials can remain valid at the provider until expiry. Keep long-lived credentials out of clients, invitations and Git. Check `relay` and `sfu` at `/api/calls` and verify actual connectivity between devices.

### Cost and usage

Direct P2P uses no Realtime media egress. [Cloudflare Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) includes 1,000 GB per account per month shared by TURN and SFU, then $0.05/GB. Workers and Durable Objects have separate quotas.

**Operator dashboard.** Open [`/stats`](https://privacy.curvlabs.xyz/stats) on your own trusted deployment and enter the separate operator password. The chat and call UI have no dashboard link. Check current usage, daily trends, projected charges and estimated meeting time. Duration estimates depend on the number of participants, bitrate and subscribed videos. Refresh manually or every 60 seconds. Browser alerts require permission and an open panel. Signing out clears the in-memory password.

Configure the first three settings below for monitoring. Store the operator password and analytics token as Worker Secrets. Docker and standalone deployments use `npm run build:docker` and omit the dashboard.

| Setting | Value |
| --- | --- |
| `CALL_ACCOUNT_ID` | Cloudflare account ID owning the Realtime resources. |
| `CALL_ANALYTICS_TOKEN` | [Analytics API token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/) restricted to that account with `Account → Account Analytics → Read`. |
| `CALL_USAGE_CODE` | Operator password. Use the same character rules as `CALL_ACCESS_CODE` but a distinct value. Never reuse room passwords or provider credentials. |
| `CALL_CYCLE_DAY` | UTC billing cycle start day, 1–31, default 1. Short months use the last day. |
| `CALL_STOP_GB` | Deployment ceiling for the overall threshold, 0–1,000 GB, default 950. Zero pauses managed service. |
| `CALL_VIDEO_STOP_GB` | Optional earlier limit for new managed video connections. Defaults to the overall threshold and cannot raise it. |
| `CALL_DEFAULT_QUALITY` | Default quality. Choose `auto`, `low`, `standard` or `high`. |
| `CALL_STATS_HOST` | Legacy option. The old configured host returns HTTP 410. New deployments do not need it. |

**Usage protection.** The hosted instance starts with both limits at 950 GB. The operator can select strict (800 GB), balanced (900 GB), extended (950 GB) or a custom integer up to the deployment ceiling. Only this numeric site-wide policy is persisted for budget control. Set a lower video limit to reserve capacity for voice.

With monitoring enabled, new TURN credentials and new SFU sessions require a successful usage check. A failed query blocks issuance. Hitting the total threshold pauses managed calls. Active rooms check approximately once a minute and end managed meetings when the limit is confirmed. Rejoining via direct mode requires fresh IP consent. Existing credentials, in-flight traffic and other sites can still consume the shared allowance. Unmonitored deployments have no automatic budget guard.

[GraphQL](https://developers.cloudflare.com/realtime/turn/analytics/) figures may be [sampled](https://developers.cloudflare.com/analytics/graphql-api/sampling/), delayed or include overlapping paths. Workers can cache snapshots for up to 30 seconds per instance. Invoices take precedence. Anonymous receive-side voice, camera and presentation counts cover the last five minute buckets in memory and may reset on eviction. They do not determine billing. A threshold cannot guarantee zero overage. Use direct mode only to avoid Realtime overage charges.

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
npm run build:docker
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

Use `npm run verify:e2e -- --voice --calls` to combine audio and video checks in a single local run.

For optional local media checks after building, run `node tests/unit/local-effects-browser.js` with the test dependencies described in `tests/unit/call-sfu-browser.js`. Use synthetic sources. Keep actual media, credentials and invitations out of evidence.

## Security Recommendations

- **Use strong room passwords**: Use `Generate Random Room` or a high-entropy room password and share it through a trusted channel.
- **Verify 128-bit Safety Numbers**: For sensitive conversations, click a peer's shield icon and compare the 8-group Safety Number out-of-band to detect active MITM attacks.
- **Use modern browsers over HTTPS**: Keep browsers up to date and serve production deployments strictly over HTTPS / WSS.

## Attribution, License & Disclaimer

- Maintained at [`Banezzz/NodeCrypt`](https://github.com/Banezzz/NodeCrypt), originally forked from [`@shuaiplus/NodeCrypt`](https://github.com/shuaiplus/NodeCrypt).
- License: **ISC**.
- Disclaimer: Provided for educational, privacy communication, and security research purposes. Users are responsible for complying with applicable laws and regulations.
