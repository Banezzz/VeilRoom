---
name: verify-nodecrypt
description: Verify NodeCrypt against a real Cloudflare Worker (local wrangler dev or deployed URL) and real headless Google Chrome via CDP, checking encrypted room join, messaging, multi-volume file transfer SHA-256 integrity, CSP/security headers, and clean PID-based teardown. Use after modifying client/js/, client/, worker/, or wrangler.toml.
---

# Verify NodeCrypt (Real-Surface Verification Harness)

This project-local verification skill drives the built NodeCrypt web client and Cloudflare Worker (`worker/index.js` + `ChatRoom` Durable Object) through real headless Google Chrome (two isolated BrowserContexts: **Alice** and **Bob**) instead of relying on mocks or build-only checks.

Before starting browser verification, ensure static Worker/Client invariants pass:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run verify:contract
npm test
```

## Launch

NodeCrypt serves the built Vite bundle from `./dist` via Cloudflare Workers `ASSETS` (`run_worker_first = true`) and relays encrypted WebSocket traffic through the `ChatRoom` Durable Object (`wrangler.toml`).

1. Ensure Node 22 is first on `PATH` and build the production client bundle (`dist/index.html` must exist before launching):

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run build
```

2. Choose **one** of two launch modes:

- **Self-managed isolated launch (recommended):** `verify-e2e.mjs` picks ephemeral free ports on `127.0.0.1`, creates a disposable Durable Object state directory (`--persist-to`), starts `wrangler dev`, runs Doctor + Drive + Evidence, and tears down by recorded PIDs automatically:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --evidence-dir /tmp/verify-nodecrypt-proof
```

- **Manual isolated `wrangler dev` launch (for interactive or multi-journey runs):** Pick an unused loopback port (e.g. `18787`), isolate Durable Object storage with `--persist-to`, and record the exact server PID:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
WRANGLER_STATE=$(mktemp -d /tmp/nodecrypt-wrangler-state.XXXXXX)
WRANGLER_LOG=/tmp/nodecrypt-wrangler-18787.log
npx wrangler dev --ip 127.0.0.1 --port 18787 --inspector-port 19229 --persist-to "$WRANGLER_STATE" >"$WRANGLER_LOG" 2>&1 &
WRANGLER_PID=$!
```

**Readiness signal (not just process spawn):** Do not drive the UI until `GET http://127.0.0.1:18787/api/health` returns HTTP `200` with `{"ok":true}` AND `GET http://127.0.0.1:18787/` returns HTTP `200` with `<title>NodeCrypt</title>` and the Worker's `Content-Security-Policy` header.

## Doctor

Run a read-only Doctor check to confirm the target instance is healthy, running the Cloudflare Worker (not a plain static server), emitting the required CSP (`worker-src 'self' blob:` while `script-src` excludes `'unsafe-inline'` and `blob:`), and—for local targets—that the listening port is owned by your recorded server PID tree:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs \
  --doctor-only \
  --url http://127.0.0.1:18787 \
  --pid "$WRANGLER_PID"
```

For a deployed HTTPS instance (omit `--pid`):

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs \
  --doctor-only \
  --url https://privacy.curvlabs.xyz
```

Exit code `0` and `"ok": true` confirm the target is safe to drive. Any failure prints the exact failing check (status code, missing `/api/health`, CSP regression, or PID ownership mismatch).

## Drive

Drive NodeCrypt through real headless Google Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, override via `--chrome <path>` or `CHROME_BIN`) over Chrome DevTools Protocol (CDP) using two independent `BrowserContext`s (**Alice** and **Bob**) with isolated `localStorage`, cookies, and download directories.

Run the core automated E2E suite against an already-running local or live URL:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs \
  --url http://127.0.0.1:18787 \
  --evidence-dir /tmp/verify-nodecrypt-proof
```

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
5. Zero app `securitypolicyviolation` / CSP console errors and zero uncaught runtime exceptions across both tabs.

For feature-specific user journeys beyond the core automated run—including login/modal password visibility toggle (`.password-toggle-btn`), random `room-xxxxxx` generation (`#randomNodeBtn`), locked share-link toggle hiding, and multi-room controls—follow the user-POV Feature Map in [features/README.md](features/README.md):
- [features/join-and-messaging.md](features/join-and-messaging.md)
- [features/file-transfer.md](features/file-transfer.md)
- [features/share-link-and-privacy.md](features/share-link-and-privacy.md)
- [features/room-controls.md](features/room-controls.md)

## Evidence

Pass `--evidence-dir <dir>` to persist objective verification artifacts that survive cleanup:

- `<dir>/report.json`: structured results covering `doctor` (HTTP status, `/api/health`, CSP directives, security headers, PID ownership), `checks.joinAndTextMessage`, `checks.pqSafetyNumberParity` (strictly matched 8-group PQ Safety Number), `checks.smallFileTransfer` (byte count, volume count, exact SHA-256), `checks.multiVolumeFileTransfer` (byte count, volume count, exact SHA-256), `checks.cspViolations`, `checks.runtimeExceptions`, and `cleanup` status.
- `<dir>/alice.png`: full-window (1280x900) PNG screenshot of Alice's Chrome tab.
- `<dir>/bob.png`: full-window (1280x900) PNG screenshot of Bob's Chrome tab.

**Evidence red lines:**
- Always drive through real DOM inputs/clicks and CDP file input / download events—never inject state into `window.fileTransfers` or call internal crypto helpers directly to fake UI state.
- For file transfers, clicking `.file-download-btn` without verifying the decompressed file written to disk is insufficient; always compare disk byte length and SHA-256 against the uploaded source file.
- Local `wrangler dev` uses HTTP/WS on `127.0.0.1` with disposable local Durable Object storage and no Cloudflare edge TLS or Cloudflare Insights script injection; when verifying production-only edge behavior (HSTS, TLS/WSS, Insights CSP), also run `--url https://<deployed-host>`.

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
| `.agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs` | Full Launch -> Doctor -> Drive -> Evidence -> Cleanup CDP harness (also supports `--doctor-only` and `--url`) | `node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --evidence-dir /tmp/verify-nodecrypt-proof` |
| `scripts/check-worker-contract.mjs` (`npm run verify:contract`) | Static contract gate enforcing Workerd entrypoint exports (Gate A), CSP `worker-src blob:` vs `fflate` (Gate B), chunk size vs WS frame cap (Gate C), and Post-Quantum Hybrid E2EE / deprecated crypto ban (Gate D) | `npm run verify:contract` |
| `npm test` (`vitest run`) | Unit tests for Worker DO/origin/CSP, client multi-peer frame batching, room bounds, and utilities | `npm test` |
