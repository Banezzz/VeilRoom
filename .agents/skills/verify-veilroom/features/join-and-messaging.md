# Join a Room and Encrypted Messaging

First-time and returning users can configure language/appearance preferences, join a password-isolated room, establish peer-to-peer keys, and exchange encrypted public or 1-to-1 private text, emoji, and pasted image messages.

## Sub-features

- `room-policy` lets the first meeting-capable arrival set call permissions, transport, default mute, sharing, dual presentations, approval and message lifetime. Other entrants follow those settings.
- `call-invitations` offer an explicit meeting preflight after redemption. Joining chat never starts capture. Admitted participants can initiate a permitted meeting, while the host owns policy and moderation.
- `message-lifetime` applies the active policy to each new message, with no read receipts or persistent timer state.
- The lobby offers one room model with independent create and join paths, with language and theme controls always available.
- `login-join`: Submitting username, room name, and optional room password connects to the per-room sharded Durable Object (`?r=<32-hex>`), completes the PQ v3 relay signaling handshake (`ML-DSA-65` + `X25519 + ML-KEM-768` + `HKDF-SHA256` + `AES-256-GCM` via `shared/relay-crypto.js`), and opens the chat workspace.
- `random-room-and-password-toggle`: Clicking `#randomNodeBtn` (`.random-node-btn`, `Generate`) generates a `room-xxxxxx` name and 16-character strong password and automatically switches `#password` to `type="text"` so the generated password is immediately visible; clicking `.password-toggle-btn` (`#togglePasswordBtn`, placed after `<label>`) manually toggles `#password` between `password` and `text` with `aria-pressed` and `Show password` / `Hide password` labels.
- The help dialog explains encrypted chat and meeting controls.
- `public-messaging`: Sending text in the main composer encrypts per peer with Post-Quantum Hybrid E2EE (`X25519 + ML-KEM-768 · AES-256-GCM`, `PBKDF2-SHA256` 210k room password KDF, `HKDF-SHA256` transcript-bound keys, and directional anti-replay counters) and renders bubbles in both sender and peer views.
- `safety-number-verify`: Each secured peer row in `#member-list` displays a short fingerprint preview (`PQ · XXXX YYYY`) and a `.member-verify-btn` shield button that opens `.safety-number-modal` with the full 8-group Safety Number (`data-safety-number`) without toggling private chat.
- `private-messaging`: Clicking a peer's `.member` row (outside `.member-verify-btn`) in `#member-list` switches the composer into 1-to-1 private mode so only the selected peer receives the message.
- `message-copy`: Clicking a bubble's copy button or double-clicking a non-system bubble copies plaintext with temporary checkmark feedback.
- `emoji-and-image-paste`: Opening the emoji picker inserts emoji; pasting images into the composer sends encrypted inline images with lightbox preview.

## How to get to it (user POV)

- Open new-room settings on the login card. Choose `#room-kind`, `#room-mode` and `#room-expiry`. In an existing room, use the host policy controls while idle. Guests can join normally or use [invitation redemption](share-link-and-privacy.md).
- After joining chat, open `#call-toggle`. Follow [room controls](room-controls.md) for admission, device selection or presentation. During a call use `#call-chat` to bring the existing composer alongside the meeting or collapse with `#call-toggle`.
- Use `[data-tab=create]` to start and `[data-tab=join]` to join. Blank fields on creation generate credentials. Check that a pasted foreign URL is rejected before any network navigation.
- Use `#help-btn` for the guide, `#door-lang` for language and `#door-theme` to change the appearance.
- Fill `#userName`, `#roomName`, and `#password` in `#login-form` (or click `#randomNodeBtn` / `Generate` to populate a `room-xxxxxx` name and auto-revealed 16-character password), optionally click `#togglePasswordBtn` (`.password-toggle-btn`) to toggle password visibility, and submit via `#login-form .login-btn` (or Enter).
- Inside `#chat-container`, focus `.input-message-input`, type text (or open `.chat-emoji-btn` / paste an image), and press `Enter` (without `Shift`) or click `.send-message-btn`.
- Click any other user's `.member` row in `#member-list` to toggle private chat mode; click the same member again to return to public chat.
- Click the shield button (`.member-verify-btn`) on any peer row in `#member-list` to inspect that peer's 8-group PQ Safety Number in `.safety-number-modal` (`X25519 + ML-KEM-768 · AES-256-GCM`) without switching into private chat mode.
- Hover a chat bubble and click `.bubble-copy-btn`, or double-click the bubble body, to copy its text.

## Driving it with verify-veilroom

Preconditions:

- Client is built (`npm run build`) and VeilRoom passes `verify-e2e.mjs --doctor-only` on an isolated local URL or target `--url`.
- Two independent browser contexts (**Alice** and **Bob**) have empty `localStorage`.

- **Automated baseline run.** Run `node .agents/skills/verify-veilroom/scripts/verify-e2e.mjs --evidence-dir /tmp/verify-veilroom-proof`. Confirm `checks.joinAndTextMessage.passed === true` and `checks.pqSafetyNumberParity.passed === true` in `report.json` with zero CSP/runtime errors.
- **Check both paths.** Open two fresh profiles, switch their language using the header and check that each contains exactly four scene controls. Use create on the first page and join on the second.
- **Toggle password visibility & generate a random room.** On `#login-form`, click `#togglePasswordBtn` (`.password-toggle-btn`) and confirm `#password` toggles `type="password"` <-> `type="text"` while updating `aria-pressed` (`"true"` / `"false"`). Click `#randomNodeBtn` (`Generate`) and confirm `#roomName` matches `/^room-/`, `#password` has 16 characters, and `#password` automatically switches to `type="text"` with `#togglePasswordBtn` visible (`aria-pressed="true"`).
- **Join the same room & verify PQ Safety Number.** In Alice and Bob tabs, fill `#userName` (`AliceE2E` / `BobE2E`), `#roomName` (up to 32 chars, allows alphanumeric plus `-`, `_`, `.`, `'`), and matching `#password` (up to 64 chars, symbols allowed; or use `#randomNodeBtn` to generate a `room-xxxxxx` room + auto-revealed 16-char password), then click `#login-form .login-btn`. Confirm `#chat-container` becomes visible, system bubble `connection secured` renders, `.connection-status-badge` shows `Connected`, `#member-list .member-name` displays the peer's username in both tabs, and both peers' `data-safety-number` values match `/^[0-9A-F]{4}( [0-9A-F]{4}){7}$/` identically (`aliceSeesBob === bobSeesAlice`). Clicking `.member-verify-btn` opens `.safety-number-modal` with the 2x4 monospace fingerprint grid and `X25519 + ML-KEM-768 · AES-256-GCM` badge while leaving private chat off.
- **Send public message.** In Alice's tab, enter `Encrypted hello` in `.input-message-input` and click `.send-message-btn`. Confirm Alice sees `.bubble.me` with `Encrypted hello` and Bob sees `.bubble.other` attributed to `AliceE2E` with `Encrypted hello`.
- **Toggle private 1-to-1 message.** In Alice's tab, click Bob's `.member` row in `#member-list`. Confirm `.chat-input-area.private-mode` activates and `.input-field-placeholder` updates to `Private Message to BobE2E`; send a message and confirm `.bubble.private-message` renders on both Alice and Bob (and not on a third peer in the same room).
- **Copy message.** Click `.bubble-copy-btn` on Bob's received bubble (or double-click it) and confirm `.bubble-copy-btn.copied` toggles on for 1.5 s.
- **Check room authority.** Join Alice's text-only room as Bob with video preferences. Bob can chat but cannot override the room. In a separate approval-required room, Bob can chat before approval without media prompts. After approval test Bob starting a direct meeting or a managed meeting in public mode. Also test restricted mode, where managed calls require the host to authorize the room first.
- **Check message lifetime.** Exercise `off`, `read10`, `read60`, `sent300`, `sent1800` and `leave` with separate disposable rooms. Verify `.message-expiry` for incoming and outgoing public and private messages. A covered, background or unfocused bubble must not start the read timer. Focus the room and expose the bubble to start it. For images also test opening the preview. Resume after a deadline to verify overdue cleanup. Check that switching tabs does not emit a read receipt.
- **Check cleanup boundaries.** Change policy and send another message. Verify already scheduled timers keep their original deadlines. In leave mode verify local messages, previews, unread indicators and transfer buffers are cleared on departure. Confirm chat stays available after an ordinary hangup.
- **Check chat alongside a meeting.** Admit Bob, join explicitly and switch between the chat drawer and compact view. Verify text, emoji, private recipient selection and file transfer while audio continues. Check the unread indicator with the drawer closed. Verify host action buttons and Safety Number checks do not toggle private messaging.
- **Ensure meeting events stay out of history.** Raise a hand and send a reaction. Verify meeting members see them, a chat-only peer receives no media and chat history contains no control, caption, board or key data. Remove Bob from the meeting, then verify he and Alice can still chat.
- **Proof.** Inspect `alice.png`, `bob.png`, and `report.json` inside the evidence directory showing both peers in `#member-list` and matching decrypted text.

- **Message tools.** With three peers verify public replies, reactions, local pins and filtered search. Send a private reply or reaction and verify the third peer sees neither. Clear messages and confirm the search and pin previews disappear.

## Gotchas

- Invitations, room passwords, optional restricted-host authorization, operator passwords and short-lived media tickets have separate scopes. Direct consent is always local. Expiry cannot retract copies or downloaded files.
- Private composer mode limits message recipients only. Call membership follows explicit room-call joins. Clear the private recipient before testing public chat.
- `preventSpaceInput` in `client/js/ui.js` allows `-`, `_`, `.`, and `'` in `#userName` and `#roomName` (up to `maxlength="32"`), while `preventPasswordSpaces` on `#password` allows up to `maxlength="64"` printable characters including symbols and only trims/blocks whitespace.
- `.password-toggle-btn` (`#togglePasswordBtn` / `#togglePasswordBtn-modal`) sits strictly **after** `<label class="floating-label">` inside `.password-input-group` so `input + .floating-label` CSS animations stay intact; when `#password` is locked (`readOnly`) by a share link, `.password-toggle-btn` is hidden and `#password` stays `type="password"`.
- Seeing `connection secured` only means the server WebSocket handshake succeeded; wait until the peer's username and `data-safety-number` appear in `#member-list` before sending messages so `X25519 + ML-KEM-768` hybrid peer key negotiation (`onClientSecured`) has finished.
- Clicking `.member-verify-btn` inside a peer `.member` row calls `e.stopPropagation()` to open `.safety-number-modal` without toggling private chat; click the `.member` row itself (or `.member-name`) when driving `private-messaging`.
- Two clients in the same room name with different passwords remain cryptographically isolated and will not decrypt each other's usernames or messages.
- No message history exists on the server: any message sent before Bob finishes joining will not be replayed to Bob.
