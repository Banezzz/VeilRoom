# Share Links, Security Headers, and Privacy Controls

Share links and privacy controls let users generate AES-GCM encrypted room invitation URLs that auto-lock room credentials and scrub query parameters on load, inspect NodeCrypt's security architecture, and rely on strict Worker HTTP headers, WebSocket origin checks, and client-side privacy deterrents.

## Sub-features

- `share-link-generate`: Selecting `Share` from the room header menu encrypts room name and password with AES-GCM into the URL fragment (`#r=...&p=...`, never sent to HTTP servers/logs) and copies the invite URL.
- `share-link-autofill`: Opening a `#r=...&p=...` (or legacy `?r=...&p=...`) link decrypts credentials into `#roomName` and `#password`, marks both fields `readOnly`, and strips both hash and query params via `window.history.replaceState`.
- `share-link-legacy-warning`: Opening an older plaintext `?node=...&pwd=...` link still populates and locks the fields (yellow tint) while displaying a legacy security warning.
- `security-architecture-modal`: Clicking `Security` in the sidebar opens an accessible dialog explaining zero-knowledge relay, memory-only storage, and forward secrecy.
- `http-csp-and-headers`: Every Worker asset and `/api/*` response carries strict `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Strict-Transport-Security`.
- `ws-origin-guard`: Cross-origin or HTTPS->HTTP downgraded WebSocket upgrade requests are rejected with HTTP `403`.
- `privacy-deterrents`: Print protection (`beforeprint`/`afterprint`), chat image drag prevention, and `#security-overlay` on `visibilitychange` while `.bubble.private-message` is visible remain active by default; keyboard shortcut interception (`PrintScreen`, `Ctrl/Cmd+P`) is opt-in (`{ interceptShortcuts: true }`) so `F12` and OS shortcuts are not hijacked by default.

## How to get to it (user POV)

- Inside a joined room, click the header three-dot menu (`#more-btn`) and select `Share` (`.more-menu-item[data-action="share"]`).
- Open the copied `#r=...&p=...` URL in a new browser tab or fresh profile to land on the pre-filled, locked `#login-form`.
- Click `Security` (`#sidebar-security-btn`) in the left sidebar to open `.security-info-modal` (close via `.security-info-close`, backdrop click, or `Escape`).
- Inspect HTTP response headers on `/` and `/api/health`, or send a WebSocket upgrade request with an untrusted `Origin` header.

## Driving it with verify-nodecrypt

Preconditions:

- Target NodeCrypt server passes `node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --doctor-only --url <url>`.
- Static contract gate (`npm run verify:contract`) passes.

- **Verify strict HTTP headers and CSP.** Run `node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --doctor-only --url <url>`. Confirm `doctor.ok === true`, `cspChecks.hasWorkerSrcBlob === true`, `cspChecks.scriptSrcExcludesUnsafeInline === true`, `cspChecks.scriptSrcExcludesBlob === true`, `x-frame-options: "DENY"`, `x-content-type-options: "nosniff"`, and `referrer-policy: "no-referrer"`.
- **Generate and open an encrypted share link.** Join a password-protected room in Alice's tab, click `#more-btn`, then click `.more-menu-item[data-action="share"]`. Confirm system feedback `Share link copied!` (and clipboard URL matching `#r=...&p=...` with neither raw room name nor password in the URL fragment or query string). Navigate Bob's fresh tab to that URL, dismiss `#welcome-modal`, and confirm:
  1. `window.location.hash` and `window.location.search` are both `""` (scrubbed by `history.replaceState`).
  2. `#roomName` and `#password` are populated and have `readOnly === true`.
  3. Entering only `#userName` and submitting `#login-form .login-btn` joins Alice's exact room and establishes peer keys.
- **Open Security Architecture modal.** Click `#sidebar-security-btn`. Confirm `.security-info-modal[role="dialog"]` appears with `#security-modal-title`, then press `Escape` and confirm the modal closes and unmounts.
- **Verify cross-origin WebSocket rejection.** Run a curl/fetch probe against `<url>/` with headers `Upgrade: websocket`, `Connection: Upgrade`, and `Origin: https://evil.example` (or confirm via `npm test` `tests/unit/worker.test.js`). Confirm HTTP `403` (`Forbidden WebSocket Origin`).
- **Proof.** Save Doctor JSON output, share-link URL redaction check, and modal/join screenshots in `--evidence-dir`.

## Gotchas

- `autofillRoomPwd` runs during `DOMContentLoaded` (and inside `openLoginModal` using `'roomName' + formPrefix` / `'password' + formPrefix`) and immediately strips hash and query parameters with `history.replaceState({}, '', location.pathname)`. Reloading the page after autofill will lose the pre-filled room credentials.
- When a share link has no password, `autofillRoomPwd` puts a transparent single space (`' '`) into `#password` to keep the floating label raised, while `loginFormHandler` calls `.trim()` on submit so the effective password stays empty (`''`).
- In headless Chrome, `navigator.clipboard.writeText` requires clipboard write permission or falls back to `window.prompt()`; grant clipboard permission via CDP `Browser.grantPermissions` (`clipboardReadWrite`) before testing `Share` clipboard copy, or handle the `Page.javascriptDialogOpening` fallback event cleanly.
- If private messages (`.bubble.private-message`) exist in the DOM, blurring or switching tabs triggers `#security-overlay` (`Content Protected`) via `visibilitychange`; always call `Page.bringToFront` before taking screenshots.
