# Join a Room and Encrypted Messaging

Join and messaging lets first-time and returning users configure language/appearance preferences, join a password-isolated room, establish peer-to-peer keys, and exchange encrypted public or 1-to-1 private text, emoji, and pasted image messages.

## Sub-features

- `welcome-wizard`: First-visit modal lets users pick English or Chinese and Light/Dark/System mode before entering the login card.
- `login-join`: Submitting username, node (room) name, and optional password completes RSA-2048 + ECDH-P384 server auth and opens the chat workspace.
- `help-flip-card`: Clicking the help button flips the login card to show usage steps and the 3-layer encryption architecture.
- `public-messaging`: Sending text in the main composer encrypts per peer (Curve25519 + password XOR + ChaCha20) and renders bubbles in both sender and peer views.
- `private-messaging`: Clicking a peer in the member list switches the composer into 1-to-1 private mode so only the selected peer receives the message.
- `message-copy`: Clicking a bubble's copy button or double-clicking a non-system bubble copies plaintext with temporary checkmark feedback.
- `emoji-and-image-paste`: Opening the emoji picker inserts emoji; pasting images into the composer sends encrypted inline images with lightbox preview.

## How to get to it (user POV)

- Open the app root URL (`/`) in a fresh browser profile to trigger `#welcome-modal`, then click `#welcome-continue` to reach `#login-form`.
- On the login card, click `#help-btn` (and `#back-btn` to return) for the usage guide, or `#preferences-btn` to reopen language/appearance selection.
- Fill `#userName`, `#roomName`, and `#password` in `#login-form` and submit via `#login-form .login-btn` (or Enter).
- Inside `#chat-container`, focus `.input-message-input`, type text (or open `.chat-emoji-btn` / paste an image), and press `Enter` (without `Shift`) or click `.send-message-btn`.
- Click any other user's `.member` row in `#member-list` to toggle private chat mode; click the same member again to return to public chat.
- Hover a chat bubble and click `.bubble-copy-btn`, or double-click the bubble body, to copy its text.

## Driving it with verify-nodecrypt

Preconditions:

- Client is built (`npm run build`) and NodeCrypt passes `verify-e2e.mjs --doctor-only` on an isolated local URL or target `--url`.
- Two independent browser contexts (**Alice** and **Bob**) have empty `localStorage`.

- **Automated baseline run.** Run `node .agents/skills/verify-nodecrypt/scripts/verify-e2e.mjs --evidence-dir /tmp/verify-nodecrypt-proof`. Confirm `checks.joinAndTextMessage.passed === true` in `report.json` and zero CSP/runtime errors.
- **Complete welcome wizard.** Navigate both tabs to `<url>`. Confirm `#welcome-modal` appears, select `[data-lang="en"]`, click `#welcome-continue`, and wait until `#welcome-modal` is removed from the DOM (after its 300 ms close transition).
- **Join the same room.** In Alice and Bob tabs, fill `#userName` (`AliceE2E` / `BobE2E`), `#roomName` (up to 32 chars, allows alphanumeric plus `-`, `_`, `.`, `'`), and matching `#password` (up to 64 chars, symbols allowed; or use `.random-node-btn` to generate a random node + 16-char password), then click `#login-form .login-btn`. Confirm `#chat-container` becomes visible, system bubble `connection secured` renders, `.connection-status-badge` shows `Connected`, and `#member-list .member-name` displays the peer's username in both tabs.
- **Send public message.** In Alice's tab, enter `Encrypted hello` in `.input-message-input` and click `.send-message-btn`. Confirm Alice sees `.bubble.me` with `Encrypted hello` and Bob sees `.bubble.other` attributed to `AliceE2E` with `Encrypted hello`.
- **Toggle private 1-to-1 message.** In Alice's tab, click Bob's `.member` row in `#member-list`. Confirm `.chat-input-area.private-mode` activates and `.input-field-placeholder` updates to `Private Message to BobE2E`; send a message and confirm `.bubble.private-message` renders on both Alice and Bob (and not on a third peer in the same room).
- **Copy message.** Click `.bubble-copy-btn` on Bob's received bubble (or double-click it) and confirm `.bubble-copy-btn.copied` toggles on for 1.5 s.
- **Proof.** Inspect `alice.png`, `bob.png`, and `report.json` inside the evidence directory showing both peers in `#member-list` and matching decrypted text.

## Gotchas

- `preventSpaceInput` in `client/js/ui.js` allows `-`, `_`, `.`, and `'` in `#userName` and `#roomName` (up to `maxlength="32"`), while `preventPasswordSpaces` on `#password` allows up to `maxlength="64"` printable characters including symbols and only trims/blocks whitespace.
- Seeing `connection secured` only means the server WebSocket handshake succeeded; wait until the peer's username appears in `#member-list` before sending messages so Curve25519 peer key negotiation (`onClientSecured`) has finished.
- Two clients in the same room name with different passwords remain cryptographically isolated and will not decrypt each other's usernames or messages.
- No message history exists on the server: any message sent before Bob finishes joining will not be replayed to Bob.
