---
name: verify-nodecrypt
description: Verify NodeCrypt (v2.1.0 Full-Stack PQ + hibernatable per-room sharded DOs) against a real Cloudflare Worker (local wrangler dev or deployed URL) and real headless Google Chrome via CDP, checking encrypted room join, messaging, optional host-led ten-person audio and three-party video meetings, multi-volume file transfer SHA-256 integrity, CSP/security headers (with optional --ignore-cf-jsd audit filtering for live Cloudflare deployments), and clean PID-based teardown. Use after modifying client/js/, client/, shared/, worker/, or wrangler.toml.
---

# Verify NodeCrypt (Real-Surface Verification Harness)

This project-local verification skill drives the built NodeCrypt web client and Cloudflare Worker (`worker/index.js` + `ChatRoom` Durable Object) through real headless Google Chrome. The default suite isolates **Alice** and **Bob** in separate browser contexts. Optional local checks add participants and use synthetic capture devices.

Before starting browser verification, ensure static Worker/Client invariants pass:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run verify:contract
npm test
```

## Launch

NodeCrypt serves the built Vite bundle from `./dist` via Cloudflare Workers `ASSETS` (`run_worker_first = true`) and relays Full-Stack PQ (`ML-DSA-65 + X25519 + ML-KEM-768 + AES-256-GCM` relay signaling over `shared/relay-crypto.js`) WebSocket traffic through per-room sharded (`?r=<32-hex>`) hibernatable `ChatRoom` Durable Objects (`wrangler.toml`).

1. Ensure Node 22 is first on `PATH` and build the production client bundle (`dist/index.html` must exist before launching):

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run build
```

2. Choose **one** of two launch modes:

- **Self-managed isolated launch (recommended):** `verify-e2e.mjs` picks ephemeral free ports on `127.0.0.1`, creates a disposable Durable Object state directory (`--persist-to`), starts `wrangler dev`, runs Doctor + Drive + Evidence, and tears down by recorded PIDs automatically:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof
```

- **Manual isolated `wrangler dev` launch (for interactive or multi-journey runs):** Pick an unused loopback port (e.g. `18787`), isolate Durable Object storage with `--persist-to`, and record the exact server PID:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
WRANGLER_STATE=$(mktemp -d /tmp/nodecrypt-wrangler-state.XXXXXX)
WRANGLER_LOG=/tmp/nodecrypt-wrangler-18787.log
dev=(npx wrangler dev --ip 127.0.0.1 --port 18787)
dev+=(--inspector-port 19229 --persist-to "$WRANGLER_STATE")
"${dev[@]}" >"$WRANGLER_LOG" 2>&1 &
WRANGLER_PID=$!
```

**Readiness signal (not just process spawn):** Do not drive the UI until `GET http://127.0.0.1:18787/api/health` returns HTTP `200` with `{"ok":true}` AND `GET http://127.0.0.1:18787/` returns HTTP `200` with `<title>NodeCrypt</title>` and the Worker's `Content-Security-Policy` header.

## Encrypted room calls

Use an up-to-date Chrome and a local build with the default direct-only configuration. Run `npm run verify:e2e -- --voice --calls` for both media checks, or select individual checks below. These checks exercise real WebRTC signaling and media transport using synthetic sources. Start with a fresh browser profile and no managed credentials. Do not send these checks to a public site.

| Check | Command | Evidence |
| --- | --- | --- |
| Audio-only meeting | `npm run verify:e2e -- --voice` | Ten participants, each receiving nine remote audio tracks. Verify 90 nonzero audio energy readings and no video transmission. |
| Video-capable call | `npm run verify:e2e -- --calls` | Three participants and six incoming directions per media kind. Check mute, late camera activation, screen sharing and hangup. Wrong receive keys must yield incoming RTP with zero decoded video and zero audio energy. |
| Optional mesh interoperability | `node tests/unit/call-mesh-browser.js` after installing the test-only dependencies listed in `tests/unit/call-sfu-browser.js` | Verify listen-only, four independent roles, hidden video suspension, bitrate caps, ICE restart and transform continuity. |
| Optional SFU interoperability | Follow the setup at the top of `tests/unit/call-sfu-browser.js` | Local RTP forwarder, wrong keys, speaker subscriptions, key rotation, subscriber recovery and teardown. No live provider credentials required. |

The first meeting-capable member owns the room. The host configures and starts the call. Guests follow that meeting and must never enter the host access code. Confirm policy, capacity and recovery through `tests/unit/meeting.test.js`, `tests/unit/worker.test.js` and `tests/unit/call-api.test.js`. These checks do not exercise the operator’s real account.

For manual checks, see [room controls](features/room-controls.md) and [call privacy](features/share-link-and-privacy.md). Verify preflight, chat/meeting transitions, reactions, live whiteboard delivery, device-local blur and captions on capable browsers. Distinguish unsupported functionality from a successful run. Report real TURN/SFU tests separately from local substitutes. Never save access codes, temporary tickets, raw session descriptions, private invitations, captions, board contents, keys or real media in evidence.

## Operator usage checks

Use a disposable local Worker and deterministic usage data to exercise [the dashboard and admission checks](features/room-controls.md). Open the main site's unlinked `/stats` page. Expect authenticated `POST /stats/api/usage` with a dedicated operator code and no separate hostname requirement. Check UTC dates, aggregate units, guard thresholds, manual and timed refresh, and open-page browser alerts. Keep the last five minutes of anonymous RTP payload estimates separate from account egress. The default browser suite cannot validate Cloudflare billing. Record only sanitized totals, excluding account IDs and credential values.

## Doctor

Run a read-only Doctor check to confirm the target instance is healthy, running the Cloudflare Worker (not a plain static server), emitting the required CSP (`worker-src 'self' blob:` while `script-src` excludes `'unsafe-inline'` and `blob:`), and—for local targets—that the listening port is owned by your recorded server PID tree:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
check=(npm run verify:e2e -- --doctor-only)
check+=(--url http://127.0.0.1:18787)
"${check[@]}" --pid "$WRANGLER_PID"
```

For a deployed HTTPS instance (omit `--pid`):

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
site=https://privacy.curvlabs.xyz
npm run verify:e2e -- --doctor-only --url "$site"
```

Exit code `0` and `"ok": true` confirm the target is safe to drive. Any failure prints the exact failing check (status code, missing `/api/health`, CSP regression, or PID ownership mismatch).

## Drive

Drive NodeCrypt through real headless Google Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, override via `--chrome <path>` or `CHROME_BIN`) over Chrome DevTools Protocol (CDP) using two independent `BrowserContext`s (**Alice** and **Bob**) with isolated `localStorage`, cookies, and download directories.

Run the core automated E2E suite against an already-running local or live URL:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
check=(npm run verify:e2e -- --url http://127.0.0.1:18787)
"${check[@]}" --evidence-dir /tmp/verify-nodecrypt-proof
```

Or run against a live Cloudflare deployment where Bot Fight Mode / JS Detections injects an inline script into the root HTML document:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
site=https://privacy.curvlabs.xyz
check=(npm run verify:e2e -- --url "$site" --ignore-cf-jsd)
"${check[@]}" --evidence-dir /tmp/verify-live-proof
```

`--ignore-cf-jsd` (boolean, default `false`) strictly ignores **only** inline script violations matching **all** of:
- `script-src` or `script-src-elem` directive with `blockedURI === 'inline'` (or matching Chromium's inline-script CSP message for `script-src` / `script-src-elem`).
- Source URL strictly equal to the target origin's root HTML document (`origin` or `origin + '/'`).
- It **never** ignores `blob:` worker violations, external script URLs, `eval`, inline event handlers (`script-src-attr`), missing source URLs, or non-root paths. Every filtered violation is still written to `report.json` under `checks.ignoredEdgeCspViolations`, and an explicit count summary line is printed to stdout.

Or run the self-contained local launch + full E2E suite via npm script:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof
```

What the core harness drives through real user UI controls:
1. First-visit Welcome wizard (`#welcome-modal` -> language selection -> `#welcome-continue`) and room login (`#userName`, `#roomName`, `#password`, `#login-form .login-btn`).
2. Mutual peer Post-Quantum Hybrid (`X25519 + ML-KEM-768 · AES-256-GCM`) handshake completion (observable via `#member-list .member-name` and `data-safety-number` in both tabs), strict Safety Number parity (`aliceSeesBob === bobSeesAlice`), `.member-verify-btn` -> `.safety-number-modal` open/close without toggling private mode, and encrypted public messaging (`.input-message-input`, `.send-message-btn`).
3. Small file (~2 KB random binary) upload via `.chat-attach-btn` -> `#file-upload-input` (`DOM.setFileInputFiles`) -> `.file-upload-send-btn`, encrypted relay, Bob's `.file-download-btn` click, `fflate` blob-worker decompression, real browser file download to disk, and Node SHA-256 byte-for-byte match.
4. Multi-volume file (~350 KB incompressible random binary, spanning 4 x 96 KB volumes) upload, chunked relay within the 512 KB Worker frame cap, Bob's download click, decompression, and SHA-256 byte-for-byte match.
5. Zero app `securitypolicyviolation` / CSP console errors (with any `--ignore-cf-jsd` root-document inline violations transparently audited under `checks.ignoredEdgeCspViolations`) and zero uncaught runtime exceptions across both tabs.

For feature-specific user journeys beyond the core automated run—including login/modal password visibility toggle (`.password-toggle-btn`), random `room-xxxxxx` generation (`#randomNodeBtn`), locked share-link toggle hiding, and multi-room controls—follow the user-POV Feature Map in [features/README.md](features/README.md):
- [features/join-and-messaging.md](features/join-and-messaging.md)
- [features/file-transfer.md](features/file-transfer.md)
- [features/share-link-and-privacy.md](features/share-link-and-privacy.md)
- [features/room-controls.md](features/room-controls.md)

## Evidence

Pass `--evidence-dir <dir>` to persist objective verification artifacts that survive cleanup:

- `<dir>/report.json`: structured results covering `doctor` (HTTP status, `/api/health`, CSP directives, security headers, PID ownership), `ignoreCfJsd`, `checks.joinAndTextMessage`, `checks.pqSafetyNumberParity` (strictly matched 8-group PQ Safety Number), `checks.smallFileTransfer` (byte count, volume count, exact SHA-256), `checks.multiVolumeFileTransfer` (byte count, volume count, exact SHA-256), `checks.cspViolations`, `checks.ignoredEdgeCspViolations`, `checks.runtimeExceptions`, and `cleanup` status.
- With `--voice`, check `checks.voice.passed`, `checks.voice.audioOnly`, `checks.voice.participants === 10` and `checks.voice.receivedAudioEnergy`. `<dir>/voice.png` captures the test meeting.
- With `--calls`, verify `checks.calls.passed` and `checks.calls.wrongKeysRejected` in the report. `<dir>/call.png` shows synthetic screen sharing.
- `<dir>/alice.png`: full-window (1280x900) PNG screenshot of Alice's Chrome tab.
- `<dir>/bob.png`: full-window (1280x900) PNG screenshot of Bob's Chrome tab.

**Evidence red lines:**
- Always drive through real DOM inputs/clicks and CDP file input / download events—never inject state into `window.fileTransfers` or call internal crypto helpers directly to fake UI state.
- For file transfers, clicking `.file-download-btn` without verifying the decompressed file written to disk is insufficient; always compare disk byte length and SHA-256 against the uploaded source file.
- Local `wrangler dev` uses HTTP/WS on `127.0.0.1` with disposable local Durable Object storage and no Cloudflare edge TLS, Bot Fight Mode / JS Detections, or Cloudflare Insights script injection; when verifying production-only edge behavior (HSTS, TLS/WSS, edge CSP), run `--url https://<deployed-host>` (adding `--ignore-cf-jsd` only when Cloudflare Edge injects root-document JSD inline scripts, and always review `checks.ignoredEdgeCspViolations` in `report.json`).

## Cleanup

**NEVER use `pkill`, `killall`, or name-based process killing**—other developer sessions or projects on the same host may be running `wrangler`, `workerd`, or Chrome.

- When using self-managed `verify-e2e.mjs`, cleanup runs automatically in `finally` and on `SIGINT`/`SIGTERM`: it terminates only the recorded Chrome and Wrangler child PID trees (`SIGTERM` -> wait -> `SIGKILL` fallback), deletes only its disposable `mkdtemp` profile/upload/download/wrangler-state directory, and preserves `--evidence-dir`.
- When running a manual `wrangler dev` instance, terminate only your recorded `$WRANGLER_PID` and its children, remove only `$WRANGLER_STATE` and `$WRANGLER_LOG`, and leave your evidence directory intact:

```bash
# Terminate recorded wrangler process tree only (never pkill)
CHILD_PIDS=$(pgrep -P "$WRANGLER_PID" 2>/dev/null || true)
kill -TERM $CHILD_PIDS "$WRANGLER_PID" 2>/dev/null || true
sleep 1
kill -0 "$WRANGLER_PID" 2>/dev/null && kill -KILL $CHILD_PIDS "$WRANGLER_PID" 2>/dev/null || true
rm -rf "$WRANGLER_STATE" "$WRANGLER_LOG"

# Verify port is released and evidence dir is intact
lsof -nP -iTCP:18787 -sTCP:LISTEN || echo "Port 18787 clean"
ls -la /tmp/verify-nodecrypt-proof
```

## Helpers

| Helper | Purpose | Example |
| --- | --- | --- |
| `.agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs` | Full Launch -> Doctor -> Drive -> Evidence -> Cleanup CDP harness (supports `--doctor-only`, `--url`, `--ignore-cf-jsd`, and local call checks `--calls` and `--voice`) | `npm run verify:e2e -- --evidence-dir /tmp/verify-nodecrypt-proof` |
| `scripts/check-worker-contract.mjs` (`npm run verify:contract`) | Static contract gates enforcing Workerd exports (Gate A), CSP `worker-src blob:` vs `fflate` (Gate B), chunk size vs WS frame cap (Gate C), Full-Stack PQ & banned crypto (`elliptic`, `js-chacha20`, `aes-js`, `js-sha256`) (Gate D), and DO WebSocket Hibernation + `?r=<32-hex>` sharding (Gate E) | `npm run verify:contract` |
| `npm test` (`vitest run`) | Unit tests for Worker DO/hibernation/sharding/origin/CSP, PQ crypto, client multi-peer frame batching, room bounds, and utilities | `npm test` |
