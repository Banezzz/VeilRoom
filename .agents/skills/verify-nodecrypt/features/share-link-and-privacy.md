# Share Links, Security Headers, and Privacy Controls

Share links and privacy controls let users generate AES-GCM encrypted room invitation URLs that auto-lock room credentials and scrub query parameters on load, inspect NodeCrypt's security architecture, and rely on strict Worker HTTP headers, WebSocket origin checks, and client-side privacy deterrents.

## Sub-features

- `call-privacy` separates the room invitation, host access code, short-lived member tickets and operator code. Direct calls require IP disclosure consent. Each participant controls their own devices.
- `share-link-generate`: Selecting `Share` from the room header menu encrypts room name and password with AES-GCM into the URL fragment (`#r=...&p=...`, never sent to HTTP servers/logs) and copies the invite URL.
- `share-link-autofill`: Opening a `#r=...&p=...` (or legacy `?r=...&p=...`) link decrypts credentials into `#roomName` and `#password`, marks both fields `readOnly`, forces `#password` to `type="password"` while hiding `.password-toggle-btn` (`#togglePasswordBtn` / `#togglePasswordBtn-modal`), and strips both hash and query params via `window.history.replaceState`.
- `share-link-legacy-warning`: Opening an older plaintext `?node=...&pwd=...` link still populates and locks the fields (yellow tint) while displaying a legacy security warning.
- `pq-safety-number-modal`: Clicking a peer's verify shield button (`.member-verify-btn`) in `#member-list` opens `.safety-number-modal` (`role="dialog"`) without toggling private chat, showing the cipher suite (`X25519 + ML-KEM-768 · AES-256-GCM`), full 8-group 2x4 monospace Safety Number, out-of-band MITM verification guidance, and a one-click Copy Fingerprint button.
- `security-architecture-modal`: Clicking `Security` in the sidebar opens an accessible dialog explaining the two-layer separation: Post-Quantum Hybrid Peer-to-Peer E2EE v2 (`X25519 + ML-KEM-768 (FIPS 203)`, `PBKDF2-SHA256` 210k, `HKDF-SHA256`, `AES-256-GCM` AEAD with directional anti-replay counters, Safety Number verification) and the zero-knowledge PQ v3 Relay Signaling Layer (`TLS 1.3 + ML-DSA-65 (FIPS 204) / X25519 + ML-KEM-768 / HKDF-SHA256 / AES-256-GCM`), plus memory-only storage and ephemeral forward secrecy.
- `http-csp-and-headers`: Every Worker asset and `/api/*` response carries strict `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Strict-Transport-Security`.
- `ws-origin-guard`: Cross-origin or HTTPS->HTTP downgraded WebSocket upgrade requests are rejected with HTTP `403`.
- `privacy-deterrents`: Print protection (`beforeprint`/`afterprint`), chat image drag prevention, and `#security-overlay` on `visibilitychange` while `.bubble.private-message` is visible remain active by default; keyboard shortcut interception (`PrintScreen`, `Ctrl/Cmd+P`) is opt-in (`{ interceptShortcuts: true }`) so `F12` and OS shortcuts are not hijacked by default.

## How to get to it (user POV)

- Open `#call-toggle` in a room. Compare direct consent (`#call-consent`) with host-only authorization (`#call-access`). Only the operator opens `/stats` from the main site. Verify there is no link from login, chat or meeting views.
- Inside a joined room, click the header three-dot menu (`#more-btn`) and select `Share` (`.more-menu-item[data-action="share"]`).
- Open the copied `#r=...&p=...` URL in a new browser tab or fresh profile to land on the pre-filled, locked `#login-form`.
- Click any peer's verify shield button (`.member-verify-btn`) inside `#member-list` to open `.safety-number-modal` (close via `.safety-number-close`, backdrop `.safety-number-bg`, or `Escape`), compare the 8-group Safety Number out-of-band, or click `.safety-number-copy-btn` to copy it.
- Click `Security` (`#sidebar-security-btn`) in the left sidebar to open `.security-info-modal` (close via `.security-info-close`, backdrop click, or `Escape`).
- Inspect HTTP response headers on `/` and `/api/health`, or send a WebSocket upgrade request with an untrusted `Origin` header.

## Driving it with verify-nodecrypt

Preconditions:

- Target NodeCrypt server passes `node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --doctor-only --url <url>`.
- Static contract gate (`npm run verify:contract`) passes.

- **Verify strict HTTP headers and CSP.** Run `node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --doctor-only --url <url>`. Confirm `doctor.ok === true`, `cspChecks.hasWorkerSrcBlob === true`, `cspChecks.scriptSrcExcludesUnsafeInline === true`, `cspChecks.scriptSrcExcludesBlob === true`, `x-frame-options: "DENY"`, `x-content-type-options: "nosniff"`, and `referrer-policy: "no-referrer"`.
- **Generate and open an encrypted share link.** Join a password-protected room in Alice's tab, click `#more-btn`, then click `.more-menu-item[data-action="share"]`. Confirm system feedback `Share link copied!` (and clipboard URL matching `#r=...&p=...` with neither raw room name nor password in the URL fragment or query string). Navigate Bob's fresh tab to that URL, dismiss `#welcome-modal`, and confirm:
  1. `window.location.hash` and `window.location.search` are both `""` (scrubbed by `history.replaceState`).
  2. `#roomName` and `#password` are populated with `readOnly === true`, `#password.type === 'password'`, and `#togglePasswordBtn` (`.password-toggle-btn`) is hidden (`display === 'none'`).
  3. Entering only `#userName` and submitting `#login-form .login-btn` joins Alice's exact room and establishes peer keys.
- **Verify PQ Safety Number parity & verification modal.** After Alice and Bob join the same room (or during `verify-e2e.mjs`), confirm both peers' `#member-list .member:not(.me)` rows expose `data-safety-number` matching `/^[0-9A-F]{4}( [0-9A-F]{4}){7}$/` and strictly equal (`aliceSeesBob === bobSeesAlice`; `checks.pqSafetyNumberParity.passed === true` in `report.json`). Click `.member-verify-btn` on Bob's row in Alice's tab and confirm:
  1. `.chat-input-area.private-mode` is NOT activated (`e.stopPropagation()`).
  2. `.safety-number-modal[role="dialog"][aria-modal="true"]` renders the `X25519 + ML-KEM-768 · AES-256-GCM` cipher suite badge and all 8 monospace `.safety-number-group` cells matching `data-safety-number`.
  3. Clicking `.safety-number-copy-btn` copies the full Safety Number, and pressing `Escape` (or clicking `.safety-number-close` / `.safety-number-bg`) cleanly closes and unmounts `.safety-number-modal`.
- **Open Security Architecture modal.** Click `#sidebar-security-btn`. Confirm `.security-info-modal[role="dialog"]` appears with `#security-modal-title` documenting both Peer-to-Peer PQ Hybrid E2EE (`X25519 + ML-KEM-768 (FIPS 203)`, `PBKDF2-SHA256`, `HKDF-SHA256`, `AES-256-GCM`) and the PQ v3 Relay Signaling Layer (`ML-DSA-65 / X25519 + ML-KEM-768 / AES-256-GCM`), then press `Escape` and confirm the modal closes and unmounts.
- **Verify cross-origin WebSocket rejection.** Run a curl/fetch probe against `<url>/` with headers `Upgrade: websocket`, `Connection: Upgrade`, and `Origin: https://evil.example` (or confirm via `npm test` `tests/unit/worker.test.js`). Confirm HTTP `403` (`Forbidden WebSocket Origin`).
- **Check capture permissions.** Verify Worker permissions for same-origin microphone, camera and display capture. A chat-only guest should receive no media prompt. Decline a device request and confirm no unexpected publication. Listen-only should not request microphone access. Reject unencrypted media on browsers without encoded transforms, leaving chat usable.
- **Verify role isolation.** Keep deployment codes, tickets and the host recovery proof out of invitation fragments, chat history, browser storage and evidence. Only the host enters a managed access code. An ordinary guest's token cannot authorize another meeting or another member’s session. After removal, the site should reject further media requests with the prior ticket. Already issued relay credentials can remain valid at the provider until expiry.
- **Check local-only features.** Use synthetic video to exercise blur. Model and WASM requests must be same-origin. With captions off or no local language pack, verify no remote recognition request is made. Where supported, explicitly enable local recognition, confirm current participants receive encrypted text, and stop it. A late join must not replay transcripts or earlier board strokes.
- **Check identity and mode isolation.** An invite must never include the operator or call code. Require fresh direct consent after hangup. In a relay-only test, verify the selected ICE candidate pair uses relay endpoints. With a denied credential request, confirm that no direct attempt occurs.
- **Check usage authentication.** Use disposable values to confirm only the dedicated operator code authorizes same-origin `POST /stats/api/usage`. A call code or short-lived ticket must fail. Verify logout clears the page, reload does not restore credentials and the old configured statistics host returns 410. Keep credentials and account identifiers out of screenshots.
- **Proof.** Save Doctor JSON output, share-link URL redaction check, and modal/join screenshots in `--evidence-dir`.

## Gotchas

- Treat a room invitation as a chat credential. Redact the entire fragment. A link does not confer host rights or bypass meeting approval. The relay processes meeting metadata. TURN sees addresses and timing, and the SFU receives negotiation metadata. Never include credentials or raw SDP in screenshots or reports.
- `autofillRoomPwd` runs during `DOMContentLoaded` (and inside `openLoginModal` using `'roomName' + formPrefix` / `'password' + formPrefix`) and immediately strips hash and query parameters with `history.replaceState({}, '', location.pathname)`. Reloading the page after autofill will lose the pre-filled room credentials.
- When a share link has no password, `autofillRoomPwd` puts a transparent single space (`' '`) into `#password` to keep the floating label raised, while `loginFormHandler` calls `.trim()` on submit so the effective password stays empty (`''`).
- Locked share-link password inputs keep `type="password"` with `.password-toggle-btn` hidden (`display: none`) and ignore toggle clicks while `readOnly === true`; clicking `#randomNodeBtn` clears `readOnly`, restores `.password-toggle-btn`, and auto-reveals the newly generated 16-character password (`type="text"`).
- In headless Chrome, `navigator.clipboard.writeText` requires clipboard write permission or falls back to `window.prompt()`; grant clipboard permission via CDP `Browser.grantPermissions` (`clipboardReadWrite`) before testing `Share` clipboard copy, or handle the `Page.javascriptDialogOpening` fallback event cleanly.
- If private messages (`.bubble.private-message`) exist in the DOM, blurring or switching tabs triggers `#security-overlay` (`Content Protected`) via `visibilitychange`; always call `Page.bringToFront` before taking screenshots.
