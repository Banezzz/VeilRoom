# Share Links, Security Headers, and Privacy Controls

Verify user-confirmed invitation redemption, local media protections, operator isolation, emergency exit, legacy link handling and authenticated room identities.

## Sub-features

- `call-privacy` separates invitations, the optional restricted-host code, short-lived media tickets and the operator password. Direct mode requires explicit IP consent. Managed failures cannot silently reveal IP addresses.
- `share-link-generate` creates temporary `#i=` links and independent `#invite=` links for the same authorization. Backgrounding the dialog must blank the QR and URL until explicit reveal. Timed host links require a relay-held key share. A guest can share the room name only.
- `privacy-center` describes actual capture, local processing, meeting transport and IP exposure. It also offers shortcut configuration and emergency exit.
- `share-link-autofill` supports older `#r=…&p=…` and `?r=…&p=…` links through the legacy locked login form. New invitations use a separate confirmation dialog.
- `share-link-legacy-warning`: Opening an older plaintext `?node=...&pwd=...` link still populates and locks the fields (yellow tint) while displaying a legacy security warning.
- `pq-safety-number-modal`: Clicking a peer's verify shield button (`.member-verify-btn`) in `#member-list` opens `.safety-number-modal` (`role="dialog"`) without toggling private chat, showing the cipher suite (`X25519 + ML-KEM-768 · AES-256-GCM`), full 8-group 2x4 monospace Safety Number, out-of-band MITM verification guidance, and a one-click Copy Fingerprint button.
- `security-architecture-modal`: Clicking `Security` in the sidebar opens an accessible dialog explaining the two-layer separation: Post-Quantum Hybrid Peer-to-Peer E2EE v2 (`X25519 + ML-KEM-768 (FIPS 203)`, `PBKDF2-SHA256` 210k, `HKDF-SHA256`, `AES-256-GCM` AEAD with directional anti-replay counters, Safety Number verification) and the zero-knowledge PQ v3 Relay Signaling Layer (`TLS 1.3 + ML-DSA-65 (FIPS 204) / X25519 + ML-KEM-768 / HKDF-SHA256 / AES-256-GCM`), plus memory-only storage and ephemeral forward secrecy.
- `http-csp-and-headers`: Every Worker asset and `/api/*` response carries strict `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Strict-Transport-Security`.
- `ws-origin-guard`: Cross-origin or HTTPS->HTTP downgraded WebSocket upgrade requests are rejected with HTTP `403`.
- `privacy-deterrents`: Print protection (`beforeprint`/`afterprint`), chat image drag prevention, and `#security-overlay` on `visibilitychange` while `.bubble.private-message` is visible remain active by default; keyboard shortcut interception (`PrintScreen`, `Ctrl/Cmd+P`) is opt-in (`{ interceptShortcuts: true }`) so `F12` and OS shortcuts are not hijacked by default.

## How to get to it (user POV)

- Open `#call-toggle` to compare `#call-consent` against restricted, host-only `#call-access`. In a public deployment neither host nor guest should need this field. Use `Alt+P` or the room privacy menu to inspect current state.
- In a joined room, use `#more-btn` and `.more-menu-item[data-action="share"]`, or `#call-invite`. Pick the destination and select `#create-invite`. The operator page `/stats` must have no link in login, chat or meeting views.
- Use `#copy-invite` or scan the generated QR code. In an isolated browser, enter a nickname and supply a password if omitted. Confirm before redemption. Meeting invitations should open preflight without automatic capture.
- Click any peer's verify shield button (`.member-verify-btn`) inside `#member-list` to open `.safety-number-modal` (close via `.safety-number-close`, backdrop `.safety-number-bg`, or `Escape`), compare the 8-group Safety Number out-of-band, or click `.safety-number-copy-btn` to copy it.
- Click `Security` (`#sidebar-security-btn`) in the left sidebar to open `.security-info-modal` (close via `.security-info-close`, backdrop click, or `Escape`).
- Inspect HTTP response headers on `/` and `/api/health`, or send a WebSocket upgrade request with an untrusted `Origin` header.

## Driving it with verify-veilroom

Preconditions:

- Target VeilRoom server passes `node .agents/skills/verify-veilroom/scripts/verify-e2e.mjs --doctor-only --url <url>`.
- Static contract gate (`npm run verify:contract`) passes.

- **Verify strict HTTP headers and CSP.** Run `node .agents/skills/verify-veilroom/scripts/verify-e2e.mjs --doctor-only --url <url>`. Confirm `doctor.ok === true`, `cspChecks.hasWorkerSrcBlob === true`, `cspChecks.scriptSrcExcludesUnsafeInline === true`, `cspChecks.scriptSrcExcludesBlob === true`, `x-frame-options: "DENY"`, `x-content-type-options: "nosniff"`, and `referrer-policy: "no-referrer"`.
- **Create a host invitation.** Generate a 10-minute, single-use invitation for a password-protected room with the encrypted password included. Verify the QR code encodes the same URL as `#invite-url` locally. Never submit it to a web-based decoder. Open the fragment without confirming and check that the address bar is scrubbed and no device permission prompt appears.
- **Redeem and revoke.** Submit the nickname once. Verify that a second redemption fails, even if the first guest did not join the meeting. Create a one-hour reusable link, then replace it. Verify old links fail and `#revoke-invite` invalidates the current one. Test expiration and empty-room cleanup separately. Manual entry with a known password must still work.
- **Check guest scope.** A guest-generated chat link cannot supply a room password or create a host grant. Test host invitations with the password excluded, muted preflight and approval required. Links must not bypass room policy or direct-IP consent.
- **Check old links separately.** Use a synthetic legacy encrypted link. Confirm automatic field population and scrubbed URL, password masking, hidden `#togglePasswordBtn` and successful peer handshake. Repeat with a legacy plaintext link and verify its warning.
- **Verify PQ Safety Number parity & verification modal.** After Alice and Bob join the same room (or during `verify-e2e.mjs`), confirm both peers' `#member-list .member:not(.me)` rows expose `data-safety-number` matching `/^[0-9A-F]{4}( [0-9A-F]{4}){7}$/` and strictly equal (`aliceSeesBob === bobSeesAlice`; `checks.pqSafetyNumberParity.passed === true` in `report.json`). Click `.member-verify-btn` on Bob's row in Alice's tab and confirm:
  1. `.chat-input-area.private-mode` is NOT activated (`e.stopPropagation()`).
  2. `.safety-number-modal[role="dialog"][aria-modal="true"]` renders the `X25519 + ML-KEM-768 · AES-256-GCM` cipher suite badge and all 8 monospace `.safety-number-group` cells matching `data-safety-number`.
  3. Clicking `.safety-number-copy-btn` copies the full Safety Number, and pressing `Escape` (or clicking `.safety-number-close` / `.safety-number-bg`) cleanly closes and unmounts `.safety-number-modal`.
- **Open Security Architecture modal.** Click `#sidebar-security-btn`. Confirm `.security-info-modal[role="dialog"]` appears with `#security-modal-title` documenting both Peer-to-Peer PQ Hybrid E2EE (`X25519 + ML-KEM-768 (FIPS 203)`, `PBKDF2-SHA256`, `HKDF-SHA256`, `AES-256-GCM`) and the PQ v3 Relay Signaling Layer (`ML-DSA-65 / X25519 + ML-KEM-768 / AES-256-GCM`), then press `Escape` and confirm the modal closes and unmounts.
- **Verify cross-origin WebSocket rejection.** Run a curl/fetch probe against `<url>/` with headers `Upgrade: websocket`, `Connection: Upgrade`, and `Origin: https://evil.example` (or confirm via `npm test` `tests/unit/worker.test.js`). Confirm HTTP `403` (`Forbidden WebSocket Origin`).
- **Check capture permissions.** Verify Worker permissions for same-origin microphone, camera and display capture. A chat-only guest should receive no media prompt. Decline a device request and confirm no unexpected publication. Listen-only should not request microphone access. Reject unencrypted media on browsers without encoded transforms, leaving chat usable.
- **Verify role isolation.** Confirm that the browser never sends the room password as managed authorization. Operators, restricted hosts and participants have different credentials. Check restricted mode first, then public mode without the call code. Deny cross-meeting subscriptions and revoked tickets. Existing provider TURN credentials may remain valid until expiry.
- **Check local-only features.** Run `node tests/unit/local-effects-browser.js` with synthetic sources after the build and optional test dependency setup. Verify same-origin RNNoise and MediaPipe assets. Compare both blur levels, a local replacement image and auto framing. Confirm a failed privacy filter stops output. The original image must not be uploaded or posted to chat. Enable speech recognition only where supported with a local pack and explicit consent. Without the pack, require no cloud transcription.
- **Inspect microphone privacy.** Confirm `#call-muted-detection` starts off. When muted without detection, local input must be disabled. Enable detection explicitly and verify local sound can trigger a reminder while the remote track stays silent. Revoke consent and verify capture stops immediately even if another permission request fails. Compare `#call-noise`, `#call-blur-level`, `#call-background` and `#call-autoframe` to the visible state. Call indicators exclude brief device preflight checks.
- **Check emergency exit.** Customize a shortcut, reject duplicate bindings and restore defaults. Using a disposable profile, press `Alt+Shift+X` while composing a draft, and separately test `#panic-exit`. Verify every room disconnects, media stops and a fresh login page replaces the chat. No stored chat content should reappear. Browser preferences need not be erased.
- **Check identity and mode isolation.** An invite must never include the operator or call code. Require fresh direct consent after hangup. In a relay-only test, verify the selected ICE candidate pair uses relay endpoints. With a denied credential request, confirm that no direct attempt occurs.
- **Check operator isolation.** In a disposable deployment send an empty POST to `/stats/api/usage` and JSON `{"stopGB":900}` to `/stats/api/policy` using `Authorization: Bearer <CALL_USAGE_CODE>`. Verify same-origin checks, 401 for incorrect credentials and failure with a meeting ticket or restricted host code. Logout clears in-memory access. Reload does not restore a credential. A configured legacy stats hostname returns 410.
- **Proof.** Record only sanitized pass/fail evidence and dashboard totals. Clear any synthetic credentials, QR codes and invite fragments from view before capturing screenshots.

- **Safety number and client status.** Expand the shield dialog. Confirm the QR is local, mismatches clear the verified state and a code from the opposite peer matches. The privacy center must lose that marker after an identity change. Verify the build status changes only after an explicit check, and permissions do not request capture.

- **Private media.** Compare all advertised and selected remote ICE candidates against the configured public gateway in the isolated lab. Reject internal hosts, unexpected related addresses and control-service names. Keep raw SDP and endpoint inventories out of evidence.

## Gotchas

- Treat a room invitation as a chat credential. Redact the entire fragment. A link does not confer host rights or bypass meeting approval. The relay processes meeting metadata. TURN sees addresses and timing, and the SFU receives negotiation metadata. Never include credentials or raw SDP in screenshots or reports.
- `autofillRoomPwd` runs during `DOMContentLoaded` (and inside `openLoginModal` using `'roomName' + formPrefix` / `'password' + formPrefix`) and immediately strips hash and query parameters with `history.replaceState({}, '', location.pathname)`. Reloading the page after autofill will lose the pre-filled room credentials.
- The placeholder space in locked empty passwords belongs to legacy autofill. A new invitation without a password accepts a separately supplied password at redemption.
- Locked share-link password inputs keep `type="password"` with `.password-toggle-btn` hidden (`display: none`) and ignore toggle clicks while `readOnly === true`; clicking `#randomNodeBtn` clears `readOnly`, restores `.password-toggle-btn`, and auto-reveals the newly generated 16-character password (`type="text"`).
- Clipboard access may require browser permission. When copying fails, the invite sheet selects the link for manual copy. Keep the clipboard and the complete URL out of evidence.
- If private messages (`.bubble.private-message`) exist in the DOM, blurring or switching tabs triggers `#security-overlay` (`Content Protected`) via `visibilitychange`; always call `Page.bringToFront` before taking screenshots.
