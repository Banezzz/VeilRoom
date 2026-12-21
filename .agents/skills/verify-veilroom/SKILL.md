---
name: verify-veilroom
description: Verify VeilRoom (v3.8.2 Full-Stack PQ + hibernatable per-room sharded DOs) against a real Cloudflare Worker (local wrangler dev or deployed URL) and real headless Google Chrome via CDP, checking encrypted room join, messaging, optional host-led ten-person audio and three-party video meetings, multi-volume file transfer SHA-256 integrity, CSP/security headers (with optional --ignore-cf-jsd audit filtering for live Cloudflare deployments), and clean PID-based teardown. Use after modifying client/js/, client/, shared/, worker/, or wrangler.toml.
---

# Verify VeilRoom (Real-Surface Verification Harness)

This project-local verification skill drives the built VeilRoom web client and Cloudflare Worker (`worker/index.js` + `ChatRoom` Durable Object) through real headless Google Chrome. The default suite isolates **Alice** and **Bob** in separate browser contexts. Optional local checks add participants and use synthetic capture devices.

Before starting browser verification, ensure static Worker/Client invariants pass:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run verify:contract
npm test
```

## Launch

VeilRoom serves the built Vite bundle from `./dist` via Cloudflare Workers `ASSETS` (`run_worker_first = true`) and relays Full-Stack PQ (`ML-DSA-65 + X25519 + ML-KEM-768 + AES-256-GCM` relay signaling over `shared/relay-crypto.js`) WebSocket traffic through per-room sharded (`?r=<32-hex>`) hibernatable `ChatRoom` Durable Objects (`wrangler.toml`).

1. Ensure Node 22 is first on `PATH` and build the production client bundle (`dist/index.html` must exist before launching):

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run build
```

2. Choose **one** of two launch modes:

- **Self-managed isolated launch (recommended):** `verify-e2e.mjs` picks ephemeral free ports on `127.0.0.1`, creates a disposable Durable Object state directory (`--persist-to`), starts `wrangler dev`, runs Doctor + Drive + Evidence, and tears down by recorded PIDs automatically:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
npm run verify:e2e -- --evidence-dir /tmp/verify-veilroom-proof
```

- **Manual isolated `wrangler dev` launch (for interactive or multi-journey runs):** Pick an unused loopback port (e.g. `18787`), isolate Durable Object storage with `--persist-to`, and record the exact server PID:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
WRANGLER_STATE=$(mktemp -d /tmp/veilroom-wrangler-state.XXXXXX)
WRANGLER_LOG=/tmp/veilroom-wrangler-18787.log
dev=(npx wrangler dev --ip 127.0.0.1 --port 18787)
dev+=(--inspector-port 19229 --persist-to "$WRANGLER_STATE")
"${dev[@]}" >"$WRANGLER_LOG" 2>&1 &
WRANGLER_PID=$!
```

**Readiness signal (not just process spawn):** Do not drive the UI until `GET http://127.0.0.1:18787/api/health` returns HTTP `200` with `{"ok":true}` AND `GET http://127.0.0.1:18787/` returns HTTP `200` with `<title>VeilRoom</title>` and the Worker's `Content-Security-Policy` header.

## Product identity

On a clean profile, switch languages in the lobby and check the logo loads. Verify the title, help, footer, picture-in-picture window, manifest and operator page show VeilRoom. The footer links to `Banezzz/VeilRoom` and credits only `Banezzz`. Check the manifest keeps the root ID and both icons load as PNGs. With an existing profile, verify preferences survive and the lobby remains immediately usable. Preserve the original `LICENSE` text in the built `LICENSE.txt`.

## Verify build

Test the footer and in-room privacy entry on a clean production build. Observe no GitHub API calls before explicit comparison. Check the commit link and repository, validate the build-time CSP hash on each embedded Workers entry (SRI on Docker room assets) and verify the deployed manifest and every listed file with `node scripts/verify-deployment.mjs` against an origin only. Test a changed file and a missing or untrusted status locally. Confirm a match and main freshness are reported separately. For live evidence, wait for main CI publication and the Worker rollout. A mocked GitHub response only tests the UI.

## Encrypted room calls

Use an up-to-date Chrome and a local build with the default direct-only configuration. Run `npm run verify:e2e -- --voice --calls` for both media checks, or select individual checks below. These checks exercise real WebRTC signaling and media transport using synthetic sources. Start with a fresh browser profile and no managed credentials. Do not send these checks to a public site.

| Check | Command | Evidence |
| --- | --- | --- |
| Recipient and dashboard boundaries | `node scripts/verify-ux.mjs http://127.0.0.1:8787` with Playwright and Chrome | Check rejected and successful room switches, locale changes, blocked storage, invite hiding, opt-in alerts, drawers, draft switching, peer disconnect and dashboard refresh using synthetic data. |
| Online invitations | `node scripts/verify-online-invites.mjs http://127.0.0.1:8787` with Playwright, Chromium and WebKit | Use only a local Worker. Check short and full formats, pre-confirmation privacy, guest passwords, one-use races, replacement, revocation and exit. Never record invitation URLs or traces. |
| Audio-only meeting | `npm run verify:e2e -- --voice` | Ten participants, each receiving nine remote audio tracks. Verify 90 nonzero audio energy readings and no video transmission. |
| Video-capable call | `npm run verify:e2e -- --calls` | Three participants and six incoming directions per media kind. Check mute, late camera activation, screen sharing and hangup. Wrong receive keys must yield incoming RTP with zero decoded video and zero audio energy. |
| Optional mesh interoperability | `node tests/unit/call-mesh-browser.js` after installing the test-only dependencies listed in `tests/unit/call-sfu-browser.js` | Verify listen-only, four independent roles, hidden video suspension, bitrate caps, ICE restart, transform continuity and two-way playback at high reported RTT. |
| Optional SFU interoperability | Follow the setup at the top of `tests/unit/call-sfu-browser.js` | Local RTP forwarder, wrong keys, high-RTT audio and video continuity, speaker subscriptions, key rotation, subscriber recovery and teardown. No live provider credentials required. |
| Meeting chat preview | Run `node scripts/verify-chat-video.mjs http://127.0.0.1:8787` with the local port, Playwright and Chrome. Verify three-party speech changes, hidden audio, restore, keyboard delivery, sharing pause, and teardown. |
| Entry integrity and recovery | Run `node scripts/verify-startup.mjs http://127.0.0.1:8787` against the local build, adjusting the port. Block all independent JS/CSS requests, reject modified programs and verify invitation fragment retention. For Docker append --external to check SRI recovery. |
| Cross-browser preflight and playback | `node scripts/verify-microphone.mjs firefox webkit chromium`, then `node scripts/verify-compatibility.mjs Firefox`, `--mixed` and `--upgrade` with an isolated Playwright install. Require rising audio energy, decoded frames and playback clocks. On macOS, use the two bundled mock WebKit 2405 processes with Playwright 1.66.0 for the Desktop Safari and iPhone direct scenarios. Report iOS hardware separately from WebKit emulation. |
| Optional local effects | `node tests/unit/local-effects-browser.js` after the SFU test dependency setup and `npm run build` | Synthetic speech-band noise, muted meter consent, local backgrounds and fail-closed camera teardown. |

The first meeting-capable member owns the room and controls policy. Admitted members can initiate within that policy. In restricted mode, only the host authorizes managed calls using the site call code. With `CALL_HOST_ACCESS=public`, neither the host nor guests enter that code. Both use short-lived, seat-scoped media credentials. Verify concurrent starts, capacity, recovery and revocation via `tests/unit/meeting.test.js`, `tests/unit/worker.test.js` and `tests/unit/call-api.test.js`. A room password must never be sent to a managed endpoint.

For manual checks see [room controls](features/room-controls.md) and [privacy](features/share-link-and-privacy.md). Test invitation redemption, automatic cleanup, screen confirmation, masking and dual presentation, collaboration, local media effects and emergency exit. Distinguish unsupported browser features and local relay substitutes from successful live tests. Keep secrets, temporary tickets, QR codes, invitation fragments, real media, private ballots and transcripts out of evidence.

## Optional private media verification

For large private meetings run `bash scripts/verify-capacity.sh --people 16 --workers 4 --sessions 64 --rich --hold-ms 12000` with Docker. For a large pool add `--turn-bps 60000000 --turn-max-bps 600000` and compare playbackMs, playbackHeldMs, mediaMs, completeMs and the actual TCP counts. Preserve the original full-window gate when recording the first sustained progress on new tracks. Repeat at 48 slots, and with 10 callers. Inspect the per-phase counts, two real UDP outages, standby activation, page errors and signed cleanup. Keep public interference confined to isolated test clients and an isolated controller.

Run `bash scripts/verify-private-media.sh` with Docker and netem support. The lab uses synthetic devices, temporary credentials, isolated networks and no public listener. Verify control signatures, the candidate allowlist, TURN relay selection, ten-person SFU, screen receipts, membership changes, drain/off and cleanup. Confirm actual ICE migration after TURN disable and SFU UDP failure. Check both providers separately and reject double-counted tunnel bytes. Pair this with `npx vitest run tests/unit/media-pool.test.js tests/unit/media-operations.test.js` for provider pins, budget guards and fail-closed behavior. Never put live deployment inventory in evidence.

## Operator usage checks

On the hosted site, check the GitHub and email challenge for the page, both API routes and operator assets while the public room remains accessible. Use an isolated cookie fixture to check that real browser requests send the operator cookie only under /stats. Use a disposable local Worker and deterministic usage data for [the dashboard and admission checks](features/room-controls.md). Authenticate same-origin `POST /stats/api/usage` and `POST /stats/api/policy` on `/stats` with an independent operator password. Exercise valid and invalid integer thresholds on disposable storage only. Check the UTC cycle, time estimates, five-minute anonymous media mix, projections, notifications and pause/resume behavior. A managed meeting must end after confirmed total exhaustion. A failed query blocks issuance without asserting exhaustion. Direct P2P requires renewed consent. The browser harness cannot validate a provider invoice. Keep only sanitized totals.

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

Drive VeilRoom through real headless Google Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, override via `--chrome <path>` or `CHROME_BIN`) over Chrome DevTools Protocol (CDP) using two independent `BrowserContext`s (**Alice** and **Bob**) with isolated `localStorage`, cookies, and download directories.

Run the core automated E2E suite against an already-running local or live URL:

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
check=(npm run verify:e2e -- --url http://127.0.0.1:18787)
"${check[@]}" --evidence-dir /tmp/verify-veilroom-proof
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
npm run verify:e2e -- --evidence-dir /tmp/verify-veilroom-proof
```

What the core harness drives through real user UI controls:
1. Unified create and join tabs, host permissions under advanced settings and room login (`#userName`, `#roomName`, `#password`, `#login-form .login-btn`).
2. Mutual peer Post-Quantum Hybrid (`X25519 + ML-KEM-768 · AES-256-GCM`) handshake completion (observable via `#member-list .member-name` and `data-safety-number` in both tabs), strict Safety Number parity (`aliceSeesBob === bobSeesAlice`), `.member-verify-btn` -> `.safety-number-modal` open/close without toggling private mode, and encrypted public messaging (`.input-message-input`, `.send-message-btn`).
3. Small file (~2 KB random binary) upload via `.chat-attach-btn` -> `#file-upload-input` (`DOM.setFileInputFiles`) -> `.file-upload-send-btn`, encrypted relay, Bob's `.file-download-btn` click, `fflate` blob-worker decompression, real browser file download to disk, and Node SHA-256 byte-for-byte match.
4. Multi-volume file (~350 KB incompressible random binary, spanning 4 x 96 KB volumes) upload, chunked relay within the 512 KB Worker frame cap, Bob's download click, decompression, and SHA-256 byte-for-byte match.
5. Zero app `securitypolicyviolation` / CSP console errors (with any `--ignore-cf-jsd` root-document inline violations transparently audited under `checks.ignoredEdgeCspViolations`) and zero uncaught runtime exceptions across both tabs.

For journeys beyond automated coverage, including one-use QR redemption, message lifetimes, PWA installation, media privacy, operator controls and multiple rooms, follow the [feature map](features/README.md).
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
- For invitations, use a throwaway room and never preserve links, QR codes or form values. Verify one-use rejection by submitting in a second isolated context. Do not mutate a production spending policy for a test.
- For installation checks use an HTTPS origin and an install-capable browser. Verify the manifest and launch target, and check that no offline chat or operator pages are cached by an application service worker.
- Local `wrangler dev` uses HTTP/WS and disposable local state. For production-only edge behavior use `--url https://<deployed-host>` and review ignored edge CSP violations if `--ignore-cf-jsd` is needed.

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
ls -la /tmp/verify-veilroom-proof
```

## Helpers

| Helper | Purpose | Example |
| --- | --- | --- |
| `.agents/skills/verify-veilroom/scripts/verify-e2e.mjs` | Full Launch -> Doctor -> Drive -> Evidence -> Cleanup CDP harness (supports `--doctor-only`, `--url`, `--ignore-cf-jsd`, and local call checks `--calls` and `--voice`) | `npm run verify:e2e -- --evidence-dir /tmp/verify-veilroom-proof` |
| `scripts/check-worker-contract.mjs` (`npm run verify:contract`) | Static contract gates enforcing Workerd exports (Gate A), CSP `worker-src blob:` vs `fflate` (Gate B), chunk size vs WS frame cap (Gate C), Full-Stack PQ & banned crypto (`elliptic`, `js-chacha20`, `aes-js`, `js-sha256`) (Gate D), and DO WebSocket Hibernation + `?r=<32-hex>` sharding (Gate E) | `npm run verify:contract` |
| `npm test` (`vitest run`) | Unit tests for Worker DO/hibernation/sharding/origin/CSP, PQ crypto, client multi-peer frame batching, room bounds, and utilities | `npm test` |
