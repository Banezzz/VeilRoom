# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

NodeCrypt (`v2.0.0`) is a zero-knowledge, Post-Quantum Hybrid end-to-end encrypted (PQ-E2EE) chat room system. The server acts as a blind relay — it never has access to plaintext messages. All encryption/decryption happens client-side. No message history is stored; data exists only in memory and rooms disappear when empty.

## Common Commands

```bash
# Development (Cloudflare Workers local dev server)
npm run dev

# Build client for production (outputs to dist/)
npm run build

# Deploy to Cloudflare Workers
npm run deploy

# Run alternative Node.js server (self-hosted option)
cd server && npm install && node server.js
```

## Architecture

### Three-Tier Structure

```
CLIENT (client/js/)
  ├── crypto.pq.js      # Post-quantum hybrid E2EE primitives (X25519 + ML-KEM-768, PBKDF2-SHA256, HKDF-SHA256, AES-256-GCM, Safety Number)
  ├── NodeCrypt.js      # Core protocol & WebSocket engine (P2P PQ hybrid E2EE v2 + relay signaling RSA-2048/ECDH P-384/AES-256-CBC)
  ├── main.js           # App bootstrap, module orchestration
  ├── ui.js             # UI rendering, forms, Safety Number & Security Architecture modals
  ├── chat.js           # Message handling & display
  ├── room.js           # Room management
  └── util.*.js         # Utilities (i18n, theme, settings, file, emoji, etc.)

SERVER (two deployment options)
  ├── worker/index.js   # Cloudflare Workers + Durable Objects (primary)
  └── server/server.js  # Node.js WebSocket server (alternative)
```

### Security Model (Post-Quantum Hybrid E2EE v2)

NodeCrypt strictly separates peer-to-peer content encryption from relay signaling:

1. **Peer-to-Peer E2EE (Post-Quantum Hybrid — `client/js/crypto.pq.js`)**:
   - **Hybrid Key Exchange**: `X25519 + ML-KEM-768 (FIPS 203)` ephemeral key agreement protects against both classical and harvest-now-decrypt-later quantum adversaries.
   - **Room Password KDF**: `PBKDF2-SHA256` (210,000 iterations) derives room-isolated secret material from the room password.
   - **Transcript-Bound Key Schedule**: `HKDF-SHA256` binds the handshake transcript and room secret into directional send/receive keys plus a 128-bit (8 × 4 uppercase hex) **Safety Number** for out-of-band MITM verification.
   - **Authenticated Encryption**: `AES-256-GCM` AEAD with directional anti-replay counters encrypts all peer-to-peer messages, images, and file volumes.
2. **Relay Signaling Layer**:
   - `TLS 1.3 + RSA-2048 / ECDH P-384 / AES-256-CBC` protects client-to-server signaling and carries only routing metadata and E2EE ciphertexts; the relay server remains cryptographically zero-knowledge.

### Key Design Principles

- Server is cryptographically blind — only relays routing metadata and E2EE ciphertexts
- No persistent storage — memory-only, ephemeral rooms
- Ephemeral forward secrecy via fresh per-session hybrid keys and zero message history
- Room-based cryptographic isolation via PBKDF2-SHA256 + HKDF-SHA256 key binding
- Out-of-band MITM verification via peer Safety Numbers (`X25519 + ML-KEM-768 · AES-256-GCM`)

## Build Configuration

- **Vite** builds client from `client/` to `dist/`
- **wrangler.toml** configures Cloudflare Workers with Durable Objects binding
- Manual chunk splitting: `crypto-libs` (`@noble/post-quantum`, `@noble/curves`, `@noble/ciphers`, `@noble/hashes`, `aes-js`, `js-sha256`)
- Source maps disabled for privacy

## Cloudflare Workers Specifics

- Entry: `worker/index.js`
- `ChatRoom` class is a Durable Object handling WebSocket connections per room
- Static assets served from `dist/` via ASSETS binding
- RSA key pair rotates every 24 hours

## Verification & Contract Gates

Use Node 22 (`export PATH="/opt/homebrew/opt/node@22/bin:$PATH"`) for all build, test, and verification commands:

```bash
# Unit test suite (Vitest + happy-dom)
npm test

# Static Worker/Client contract gates (run before deploy or PR)
npm run verify:contract

# Real-surface E2E verification (builds/launches isolated wrangler dev + 2 headless Chrome tabs)
npm run build && npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof
```

For full real-browser verification procedures and user-POV journeys (including `--url <deployed-url>` and `--doctor-only`), use the project-local skill in `.agents/skills/verify-nodecrypt/SKILL.md` and its feature map in `.agents/skills/verify-nodecrypt/features/README.md`.

### Rule ↔ Gate Enforcement Table

| Engineering Invariant | Enforcing Gate / Test |
| --- | --- |
| `worker/index.js` only exports handler functions/classes (`default.fetch` + Durable Object/helper functions); constants live in `worker/utils.js` (workerd entrypoint safety) | `npm run verify:contract` — Gate A (`scripts/check-worker-contract.mjs`) |
| When `client/js/` imports async `fflate` (`deflate`/`inflate`), Worker CSP includes `worker-src 'self' blob:` while `script-src` excludes `'unsafe-inline'` and `blob:` | `npm run verify:contract` — Gate B (`scripts/check-worker-contract.mjs`), `tests/unit/worker.test.js`, `npm run verify:e2e` |
| Client file volume size fits inside Worker WS frame cap (`Math.ceil(DEFAULT_VOLUME_SIZE * 2.5) <= MAX_WS_MESSAGE_BYTES`) and multi-peer batches stay `<= 512 KB` | `npm run verify:contract` — Gate C (`scripts/check-worker-contract.mjs`), `tests/unit/fileTransfer.test.js` |
| Post-quantum hybrid E2EE enforced (`@noble/post-quantum`, `@noble/curves`, `@noble/ciphers`, `@noble/hashes` in `package.json`; `client/js/crypto.pq.js` imports `ml_kem768`/`x25519`/`gcm`/`hkdf`; `client/js/NodeCrypt.js` imports `./crypto.pq.js`) and legacy `elliptic` / `js-chacha20` banned | `npm run verify:contract` — Gate D (`scripts/check-worker-contract.mjs`) |
| Durable Object RSA cold-start serialized via `blockConcurrencyWhile`, WebSocket `Origin` checked, malformed handshakes/oversized frames rejected without logging secrets | `npm test` (`tests/unit/worker.test.js`) |
| End-to-end room join, PQ Safety Number parity (`checks.pqSafetyNumberParity`), encrypted messaging, small + multi-volume (350 KB random) file relay & SHA-256 download integrity with 0 CSP/runtime errors | `npm run verify:e2e` (`.agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs`) |

## Development Notes

- Client is vanilla ES6+ JavaScript (no framework)
- Peer-to-peer E2EE uses audited `@noble/*` pure-JS packages (`@noble/post-quantum`, `@noble/curves`, `@noble/ciphers`, `@noble/hashes`); relay signaling retains `aes-js` and `js-sha256`
- HTML sanitization via DOMPurify
- User-facing terminology is unified on **"Room / 房间"** (`Enter a Room` / `进入新的房间`, `Room Name` / `房间名称`, `Room Password` / `房间密码`, `Generate Random Room` / `随机生成安全房间`, generated prefix `room-xxxxxx`), while the brand name `NodeCrypt` and existing i18n keys (`ui.enter_node`, `ui.node_name`, etc.) remain stable for compatibility
- Login & join-room modal password visibility toggles (`#togglePasswordBtn` / `#togglePasswordBtn-modal`, `.password-toggle-btn`) must be placed strictly **after** `<label class="floating-label">` to preserve `input + .floating-label` CSS animations; `#randomNodeBtn` auto-reveals generated passwords (`type="text"`), while share-link `readOnly` locked passwords stay masked (`type="password"`) with `.password-toggle-btn` hidden
- `server/server.js` includes `clientId` on `server-key` and `s: member` on member lists (`a: 'l'`) for full PQ v2 parity with `worker/index.js`
- Global config available at `window.config = { wsAddress, debug }`
- Unit tests use Vitest (`tests/unit/*.test.js`); real-browser E2E checks live in `.agents/skills/verify-nodecrypt/`
