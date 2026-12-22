# VeilRoom 3.8.9

[简体中文](README.md) · [Open VeilRoom](https://privacy.curvlabs.xyz/) · [Author Banezzz](https://github.com/Banezzz)

VeilRoom is a self-hostable, end-to-end encrypted chat and meeting app. Join a room with a nickname, exchange messages, images and files, or start a voice call, video meeting or screen share. No account is required. The server keeps no chat history, so newcomers see only new messages. Chat and meetings share a hybrid post-quantum key exchange (X25519 + ML-KEM-768). Browsers encrypt messages and media frames with AES-256-GCM.

[Verify build](#verify-build) · [Room calls](#room-calls) · [Invitations](#invitations-and-message-lifetime) · [Privacy and compatibility](#encryption-privacy-and-compatibility) · [Deployment](#deployment) · [Global media clusters](docs/cluster.en.md) · [Advanced media](docs/private-media.en.md) · [Upgrading](#upgrading-an-existing-deployment) · [Usage](#cost-and-usage) · [Development](#local-development--verification)

**Media clusters.** The [deployment guide](docs/cluster.en.md) covers 1–1,000 nodes. New control endpoints default to port 41443. Above ten nodes, regional selection limits browser tests to four endpoints. Import existing deployments for comparison and export only.

## First room

1. Open the [hosted instance](https://privacy.curvlabs.xyz/). Choose Chinese or English and switch the theme in the header. Shift-click the theme button to follow the system.
2. Select **Create room** for chat, files and calls. Entering a room does not request microphone or camera access. Toggle video in the same call. **Room settings** lets the host restrict calls, video and sharing, set a transport, admission rules and message lifetime.
3. Blank creation fields generate a nickname, room name and strong password. **Generate** reveals random room credentials. Hide the password before sharing. Matching names and passwords are necessary to decrypt messages. Entering an existing name does not reserve it.
4. Share a timed invitation from the room menu through a trusted channel. Guests can open the link, paste a same-site invitation under **Join room**, or enter room details manually. The user confirms redemption. Ask for the password separately when omitted. Entry alone does not start media capture.
5. Click a peer’s shield and compare all eight groups of the safety number independently. Expand **QR and identity check** to show the QR or enter the code provided by the peer. A match applies to this connection only. Recheck after reconnecting. Pasting your own code back cannot establish who is at the other end.

**Random nicknames.** Click the dice next to your name or leave it blank when creating a room, joining one or accepting an invite. Your browser picks one of 600 short words in the current language and independently draws four digits (0000–9999), for example Lark0042. Each language has six million combinations.

**First come, first served.** Connected members keep their names as people join or leave. The joining browser checks earlier members’ names over end-to-end encrypted channels. Only the newcomer adjusts a conflicting prefix, including for a typed name. Random nicknames retain their four digits. A local notice shows any change.

On reconnect, the same page tries the last name actually used. Names are not reserved while offline or restored after a reload, exit or page close. If earlier members have not responded within five seconds, a single word from the pool is replaced by a two-word combination. Older clients, timeouts or incomplete authentication can still result in duplicates. Verify identity using safety numbers.

**Self-hosting** includes encrypted chat and direct P2P calls by default. To hide IP addresses from other callers or host video meetings for 5–16 people, review the [connection options](#room-calls) and [managed setup](#optional-cloudflare-realtime-setup). The hosted instance and your deployment manage rooms and quotas separately.

## Chat features

- **Room transitions.** The More menu stays open and keeps keyboard focus during membership changes. When adding a room from the sidebar, an empty room can be joined immediately. An occupied room requires an authenticated connection to at least one member. If verification fails or times out, the original call and chat stay open while you check the password. Cancelling or editing the destination stops the pending connection. A successful switch leaves the previous call and applies its expiry rules. After a relay disconnect, peers must authenticate again and private sending remains paused.
- **Photos and files.** Pasted images keep their order. If processing is still underway, wait for the previews and send again. The file dialog shows the audience, accepts additional drops and closes on Escape. Pending images do not follow you across conversations.

- **Recipients and drafts.** The mobile member drawer blocks the underlying composer. Choose a member and verify the name and initial before sending privately. Group and private text drafts stay separate in tab memory. Switching clears pending images and reply context. Sending pauses if the recipient disconnects. Copy any text you need before choosing Back to group. Rejoining with the same name cannot inherit the old draft. Clearing history, leaving the room or reloading clears corresponding drafts.
- **Connection and delivery.** Tap the title to see the full room name. The relay status is separate from authenticated peer connections. Messages without connected recipients are marked local only. If authentication fails, check passwords over a trusted channel. Connection status gives no read receipts.
- **Notifications and preferences.** Desktop notifications default to off. Enabling them gives generic alerts. Public text and filenames require separate preview consent and can appear on lock screens or in notification history. Private content always stays hidden. When browser storage is unavailable preferences are temporary. Check identities again after reconnecting.

- **Emoji picker.** The chat emoji picker loads a pinned, digest-checked catalog from the same site on first use. Favorites and skin tone stay in memory. Existing IndexedDB data from previous releases is left untouched.
- **Replies and reactions.** Use the message menu to reply, react or pin on this device. Replies reference an ID. A recipient without the original cannot reconstruct the quote. Private interactions stay between the original peers.
- **Search & media.** Search retained messages locally, filter files, photos and links, or jump to unread content. The meeting sidebar and room share unread state. Only messages visible in the focused window are marked read. Close an image using Escape, the backdrop or the close button.
- **Retry.** Senders can retry failed transfers while the original recipients remain online. Group file recipients are fixed to authenticated peers when the picker opens. A membership or safety number change during reading, compression, volume transfer or retry stops further sends. Review recipients and select the file again. Already sent volumes cannot be recalled. Expiry or cleanup removes associated previews, pins and retry controls.
- **Multi-Room & 1-to-1 Private Chat**: Join multiple encrypted rooms simultaneously with unread badges; click a peer in `#member-list` to toggle encrypted 1-to-1 private messaging, or click the shield icon to verify their Safety Number without activating private mode.
- **Encrypted File Transfers**: Single-file and multi-file archive uploads compressed asynchronously with `fflate` Web Workers, split into **96 KB chunks** (`DEFAULT_VOLUME_SIZE`) to stay within the **512 KB WebSocket frame cap**, verified with **SHA-256** on download, and protected by a **50 MB per-transfer size guard** and WebSocket backpressure throttling.
- **Adaptive Image Paste**: Paste images directly into the composer (8 MB input limit), adaptively resized and encoded (WebP / JPEG) to fit within the `180 KB` data URL relay budget, encrypted end-to-end with lightbox preview.
- **[Invitations and message lifetime](#invitations-and-message-lifetime)** Generate QR codes locally, limit redemption, revoke invitations, expire messages and exit all rooms quickly.
- **One-Click Random Secure Room & Password Toggle**: Password visibility toggles on both the login card and join-room modal; clicking `Generate` fills a random `room-xxxxxx` name and 16-character strong password and automatically reveals the password input for immediate copying.
- **Live Connection Status & Clear Chat & Cache**: Real-time header status badge (`Connected` / `Connecting...` / `Reconnecting...` / `Disconnected`) plus one-click `Clear Chat & Cache` to purge in-memory messages and cached file transfers for the active room.
- **Strict CSP & Security Headers**: Cloudflare Worker enforces strict `Content-Security-Policy` (`script-src` excludes `'unsafe-inline'` and `blob:`, `worker-src 'self' blob:` supports `fflate` workers and same-origin media encryption workers), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Strict-Transport-Security`, WebSocket `Origin` enforcement, and `DOMPurify` HTML sanitization.

## Security Architecture (v3.8.9)

VeilRoom separates end-to-end content protection from the encrypted client-to-relay channel. Both use `@noble/*` for hybrid key agreement.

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
| CI | GitHub Actions (`.github/workflows/ci.yml`, `.github/workflows/main.yml`, Node 22 via `.nvmrc`) |

## Room calls

On small screens, preflight scrolls above the join and direct-IP consent controls. Return to chat at any time. An active solo call and a pending approval have distinct labels. Browsers lacking screen capture can still view presentations.


**For 5–10 people**, leave transport on Automatic to prefer an available SFU. Leave the camera off for voice. Use host restrictions only if the whole group must disable video and sharing. Direct calls always require IP consent.

| Connection | Audio only | Audio and video | Media path and trade-offs |
| --- | ---: | ---: | --- |
| Direct P2P | 12 | 4 | Browsers send to each peer. [Cloudflare’s free STUN service](https://developers.cloudflare.com/realtime/turn/faq/) helps discover addresses. Callers may see one another's public IPs. Restrictive networks can block direct connections. |
| TURN relay | 12 | 4 | Each pair exchanges media through a relay. Peers see the relay address. The relay sees IPs and timing. Useful for small groups that need IP privacy or cannot connect directly. |
| SFU forwarding | 16 | 16 | Self-hosted publishers can encode two independently encrypted camera layers. The SFU forwards it to subscribers. Peers do not need to exchange IPs. The service sees connection and track metadata. Suitable for larger meetings. |

Limits include the initiator and apply to the call only. In a ten-person call each P2P or TURN client uploads nine copies of its audio. An SFU client uploads one. Actual capacity depends on devices, upload bandwidth and network conditions.

### Start or join

1. **Create a room.** The first meeting-capable client to enter an empty room becomes host. The host sets call permissions, connection, default mute, admission, sharing permissions, dual presentations and message lifetime. Existing rooms use the host's policy. Save changes before starting a call.
2. **Start a meeting.** The host and admitted members can start or join the same meeting. Chat-only rooms have no calls. Public deployments require no extra call code. On restricted deployments, the host first authorizes managed calls with a separate site code. The browser uses the room password for local cryptography only. It does not authorize spending.
3. **Join.** After the encrypted handshake, the host client automatically admits peers or asks the host to approve them. Joining chat does not start capture. Test devices, join muted or listen without microphone access. Direct connections require explicit consent to possible IP exposure on every join.
4. **Manage.** The host can lock the meeting, request a mute, remove participants, transfer the role or end the call for everyone. A mute request requires the recipient's agreement. Locking, denying or removing a participant does not remove them from chat.
5. **Leave.** An admitted member can take over after an explicit host departure. A disconnected host can recover within 20 seconds using a one-time proof held in the same page's memory. Reloading or closing the page loses that proof. The relay handles succession on the next synchronization after the grace period. Empty rooms lose their settings.

**Automatic selection** prefers SFU, then TURN. Direct calls require consent. When enabled, the optional **Test on join and during calls** control sends short parallel WebRTC probes. Candidate gateways see the connecting IP. Chat and direct calls do not probe. The room shares a controller decision. Non-cascaded calls use one path. The server re-evaluates the actual roster as people join or leave. A substantial improvement can trigger a coordinated change for everyone. No headcount input is required.

### Call continuity and multi-region meetings

- An enabled probe can run again as quality degrades or periodically during the call. Live diagnostics include round-trip time, loss, jitter, resolution and probable bottlenecks. Automatic layouts follow the active speaker while respecting explicit pins.
- Compatible self-hosted nodes receive two independently encrypted VP8 camera tracks, each with its own key and counter. Gallery tiles, document mode and constrained paths can select the smaller stream. Audio and presentations take priority over cameras.
- **Large meetings.** A 16-person video call normally uses 32 SFU sessions. Reconnection, TURN assistance and moves require headroom. The private SFU can distribute the seats of one meeting across one to four forwarding instances, selected automatically from available CPU. At eight callers, automatic quality reserves bandwidth for speech and screen sharing. A stalled track is checked with its publisher over encrypted signaling before recovery. See [capacity tests](docs/cluster.en.md#large-meeting-capacity-tests).
- **Fast failover.** For multi-node private SFU calls, preflight offers path tests and fast failover, both checked by default. With unanimous consent and spare capacity, a meeting can preconnect up to two measured private SFUs. A client that only supports one spare limits the room to one. With fast failover enabled, video participants can use same-node TURN over TCP from their first connection on a well-provisioned private SFU. Each spare sees the connection IP and consumes sessions and a small amount of control traffic. For 12 or more video participants a standby with enough capacity can prepare same-node TCP send and receive paths. New private TURN admission credentials last up to 120 seconds. See [expiry and compatibility](docs/private-media.en.md). Capture tracks stay detached from its senders until promotion. Check the number of ready routes under Transport in the privacy panel. Without a ready spare, clients must reconnect. TURN can also trigger early route checks and never silently switches to direct.
- During media-only outages, direct and relay peers retry ICE. SFU publishing can restart twice within the existing session allowance using new keys and session identities. Severe congestion can temporarily reduce the resolution of a large SFU presentation on automatic quality. Managed recovery retries a temporary TURN server failure once. Admission failures and quota refusals require attention.
- Presentation receipts clear during reconnection. A returning presenter waits for the old seat to clear before requesting it again. Mute and pause remain in effect. A previously working TURN pair with no usable replacement candidates may request one fresh configuration under the same admission and quota. Relay-only policy still applies.
- Short managed-call interruptions suspend media for up to 20 seconds. Recovery requires admission to the same meeting. Direct calls need fresh consent. Reloading discards credentials and requires signing into the room again. A recent reload can reopen preflight for confirmation. A newly available microphone recovers muted. Camera restart requires confirmation.
- With cascading enabled, different regions can subscribe to encrypted RTP across SFUs. Browser keys remain in the authenticated peer channels. Planned changes prepare parallel connections before participants commit together. Hard failures or insufficient capacity can interrupt calls.
- Build verification also compares reported self-hosted media digests. This relies on honest server reporting and cannot attest host memory. The operator dashboard displays bridge traffic, forecasts and health alerts. Browser notifications require permission and an open dashboard.

### Invitations and message lifetime

- Open invitations from the room menu or meeting toolbar. The host can invite people to chat or to the matching voice/video preflight, choose default mute and optional password inclusion, set a ten-minute or one-hour lifetime and limit redemption to one use. Guests can share the room name only. QR generation runs locally.
- Each new host invitation replaces the previous one. Confirm with a nickname to redeem. An encrypted password is filled in automatically. A protected room only asks for the password after redemption if the host omitted it. Older links without a password may show an optional field. One use applies at redemption even if the meeting is never joined. Revocation, replacement, expiry or an empty room cannot recall a password already received or prevent manual entry. An invitation grants neither host privileges nor automatic approval.
- The `#invite=` fragment contains decryption material. A timed invitation also needs a relay-held share returned at redemption. Treat the complete URL, QR code and clipboard contents as sensitive. Legacy `#r=…&p=…` links still work.
- A pasted invitation stays in the join form across language changes. The default short URL uses your own domain and `#i=` followed by 44 characters (76 total on `privacy.curvlabs.xyz`). **Keep the issuing room tab online** after closing the dialog. Reloading, leaving, disconnecting or browser suspension can interrupt delivery. Guest short links last at most one hour.
- While presenting, even when paused, invitations are copy-only. Paste outside the shared screen. After sharing stops, reveal a still-valid invitation explicitly. Editing a pending join cancels the old connection. Confirm again to reuse an already redeemed invitation in the same dialog.
- Backgrounding the invitation dialog or printing hides the URL and clears QR pixels. Choose Reveal to display the same still-valid invitation. Operating system snapshots cannot be prevented reliably. Malformed links are rejected before requesting a name.
- Choose **Full link** for later sharing. The QR and clipboard follow the selected format. Both formats share one invitation, expiry and redemption count. A full link works independently of the temporary channel, subject to existing room and grant rules. Rich text can show the destination and domain. Plain text contains the actual URL. Use the current client for short links. Six-part legacy links still work.
- Short URLs carry the destination and a SHA-256 commitment to the entire randomized sealed invitation. The issuing tab holds the sealed invitation in memory. Only after confirmation does the recipient fetch it over a separate hybrid post-quantum end-to-end encrypted connection, verify it and proceed to normal redemption. No third-party shortener or persistent lookup table is used. The relay still handles connection timing, routing identifiers and existing timed grants. Browser history, system clipboards and messaging apps may retain URLs. Share privately.
- The host can turn automatic expiry off, clear after reading (10 or 60 seconds), clear after sending (5 or 30 minutes), or clear on meeting departure. Each client uses its own visibility and clock. No read receipts are sent. Background tabs and in-progress file transfers do not start read timers. Browser suspension can delay cleanup. Expiry removes local messages, associated in-memory transfers and previews. It cannot erase downloads, copies or material retained elsewhere.

### During a meeting

- **Preflight and layout.** Preview your video, test microphones, play a speaker tone and check latency. Two-person video highlights the other participant. Drag the self-view or use the arrow keys on its handle. Switch to grid, speaker, presentation or distraction-free view. Collapse the stage for chat. Resize desktop chat by dragging its divider or using arrow keys. On touch screens swipe between participants, double-tap to adjust the video or switch cameras where available.
- **Network and presentation receipts.** Tiles distinguish camera off, starting, waiting for frames, stalled decoding and reconnection. After a gap during key rotation, supported browsers request a fresh key frame once video authentication resumes, at most once per second per receiving transform. The share bar reports the surface type and available outgoing dimensions and FPS. Prioritize text to reserve bandwidth. A frame confirmation reports browser presentation of a frame. A pause confirmation reports player source detachment. Neither proves human attention or absence of recording. Older clients, background tabs, unselected presentations and browsers without frame callbacks may not acknowledge. No window title is sent as feedback.
- **Quick tools.** More tools includes the board, captions and lower data usage. Data saver in device settings caps outgoing video at 5 fps. Privacy shows handshake, safety numbers, build status, capture and device permissions without activating devices.
- **Layouts and chat.** Switch between gallery, speaker and presentation layouts, pin, zoom or go full screen. Use the chat sidebar for messages, images, files and private chats. Open system picture-in-picture from the meeting tools when supported, or minimize the meeting. Adjust each participant's local playback volume independently.
- **Speaker preview in chat.** Open meeting chat or minimize a call to see the remote speaker at the top of the chat. Collapse with the upward arrow and restore with Show speaker preview. Audio continues. Switch to a presentation while someone is sharing, or tap the preview to return to the meeting. The preview uses existing tracks and shows a name and initial without video.
- **Screen sharing.** One person presents by default. The host may allow two simultaneous presenters. Switch between them, keep the camera on independently and choose a document, slides or motion preset. Confirm each new or replacement source. Include audio only when explicitly enabled and supported. Local redaction masks hide selected regions before sending. If masking fails, the protected source stops. Masks stay fixed on the frame. Recheck them after scrolling or moving a window. Annotations and the laser pointer do not redact content. VeilRoom suppresses its own chat notifications during sharing. Check other applications separately.
- **Collaboration.** Raise a hand, react, draw on the board, or use the laser pointer, pen, arrows and ellipses on a presentation. Board history is not replayed. With 3–16 participants including the host, the host can open an anonymous poll with 2–6 options. Everyone must vote or abstain to reveal totals. A roster or host change or a three-minute timeout cancels the round. Pairwise masks protect individual choices, but collusion or unanimous results can reveal them.
- **Devices and network.** Choose input, output and camera devices where supported. Diagnostics show latency, jitter, loss, bitrate and available video dimensions and frame rates. Choose auto, low, standard or high quality. Voice takes priority on weak links. A red network indicator lowers the sending quality and frame rate while keeping visible cameras subscribed. For documents, try the text or slides preset. Packet loss can delay updates. Turning off your camera temporarily leaves more bandwidth for the presentation. After sharing stops, network reports from retired tracks no longer affect current quality. Click the signal bars by a name to inspect latency and packet loss. If both sides see only their own preview, save anything needed and end the call. Both participants should reload and rejoin to clear older clients that can stop receiving video. Reloading clears chat history. Leaving, switching rooms, going offline or losing signaling stops capture.
- **Microphone check.** In preflight or device settings, grant access, speak, pause and speak again. Check that the meter follows both changes. The test lasts up to 15 seconds. Initial sound followed by prolonged silence prompts a retry. If the browser reports a running context with a frozen audio clock, the app tries to restart the same graph once without requesting capture again. Muted and listen-only choices survive a meeting starting in the same room. Confirm direct IP exposure again before joining. The level meter and status are local. No recording, playback or upload occurs. The check tries to resume paused audio and stops if input stays silent or interrupted. Choose **Retry mic** after checking site permissions and your microphone or headset. If Safari blocks the optional AI noise filter, the check stops. Choose **Turn off AI noise reduction and retry** to use browser processing. **Test sound** plays a separate speaker tone.
- **Playback and mute.** You can mute a live mic while a device switch awaits permission. A replacement mic inherits mute. If the browser pauses playback, use the resume button in the call. Denoising runs locally. If the model fails to load, capture stops until you explicitly retry without the filter.
- **Local audio.** RNNoise denoising is optional. Muted-speech reminders are off by default. Opting in keeps a local microphone meter active while the outgoing audio track remains disabled. Switching reminders off withdraws consent. Check device settings if input is silent or disconnected.
- **Video effects and captions.** The in-call blur switch sits beside the light and strong settings. Both levels process pixels locally. Background effects require an available offscreen WebGL context. You can also choose a local JPG, PNG or WebP background up to 6 MB, and auto framing. Processing loads self-hosted MediaPipe resources on demand (approximately 11 MB of WASM). The image file stays local. Participants see the composite. Segmentation can make mistakes, so check the preview. A failed effect stops video. Captions require `SpeechRecognition.processLocally` and an available language pack. Only the user's microphone is transcribed, with encrypted live captions sent to meeting participants and no cloud fallback.
- **Background changes during reconnects.** Auto framing changes the crop and can leave the background visible. When you enable blur or apply a virtual background, the previous video stops first. If you go offline while the effect loads, the camera stays off after TURN or SFU reconnects. Check your background settings and turn the camera back on manually. Direct calls end on the browser’s offline event and require rejoining. If the page was already open before the update, reload it after your call.
- **Privacy and shortcuts.** Open Privacy with `Alt+P` to inspect IP exposure, media and capture states. Defaults are `Alt+A` mute, `Alt+V` camera, `Alt+S` share, `Alt+H` hand and `Alt+C` chat. Customize them in Privacy. Ordinary shortcuts skip inputs and dialogs. `Alt+Shift+X` exits all rooms on this page, stops capture, disconnects and discards messages and drafts. Browser or OS shortcuts may take precedence.
- **Installation.** Use the browser menu to install or add the site to the home screen where supported. The PWA uses an app manifest without an offline content cache. Communication requires a network connection.

### Encryption, privacy and compatibility

In every mode, browsers distribute independent random 256-bit sending track keys over the authenticated X25519 + ML-KEM-768 chat channel. In addition to WebRTC transport security, AES-256-GCM protects encoded frames, authenticates track context and required clear codec headers, and rejects replays using frame counters. SFU publishers rotate keys on membership changes. Use a strong room password and verify Safety Numbers over a trusted independent channel for sensitive calls.

VeilRoom does not record calls or persist media, media keys, captions, board strokes, annotations, ballots or user-entered operator passwords. Explicit downloads and clipboard copies can remain on devices. Browser storage can retain preferences, shortcuts and the relay signing public key. The operator configures service secrets. Durable Objects persist relay identity keys and rotation state, and can store an operator-selected usage threshold. During hibernation, Durable Object WebSocket attachments retain necessary relay state, the host recovery digest and the server-side share of a timed invitation. They do not contain the full invitation or room password. OS paging, browser diagnostics and participant recordings are outside the application's control.

Use HTTPS (or localhost) and a current Chrome, Edge, Firefox or Safari with [WebRTC encoded transforms](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform) and the relevant codecs (Opus for audio, VP8 for video). Incompatible browsers retain chat. Calls never downgrade encryption. Screen sharing requires `getDisplayMedia`.

### Interruptions and recovery
- Each Workers production page ships its startup program and styles with the HTML. The lobby and operator page have separate policies. Visitors may see different releases during propagation, but a new page needs no second request for matching entry scripts or styles. Use Reload if needed. The invitation fragment is preserved. Active calls are never automatically reloaded.
- Firefox listen-only mode requests no microphone permission. Direct access can be limited on some networks without capture permission. After an explicit microphone or camera grant, the app renegotiates the direct route and rebuilds expired connections with fresh keys. To stay listen-only, ask the host about TURN or SFU when available.
- While waiting for first-time mic, camera or screen permissions, click the same control again to cancel. You may still need to dismiss the system picker.
- Changing invitation options clears the pending result. Generate a new link and revoke any previously shared revocable links separately. Zooming a message outside the mobile visual viewport does not mark it read or start its read-to-expire timer.
- Retry a failed first connection from the same screen. An already redeemed one-use invitation can finish joining while its dialog remains open. Closing or refreshing before joining requires a new invitation. The host view clears expired, used or revoked links and QR codes.
- A file picker returning after a room switch cannot populate the new attachment dialog. Delayed transfer errors stay in the original room.
- After a failed lens switch, reopening the mobile preview retries the last usable camera. During a call, failed microphone and camera changes leave the active device selected.
- You can mute or stop live video and sharing while awaiting device permissions or reconnecting. A late grant cannot restart a stopped source. Switching sources while paused keeps screen video and audio paused until you resume.
- If direct audio is missing, check the other participant’s mute state. If retrying fails, the host can start another meeting with TURN or SFU when available. Connection policy never changes automatically in response to this warning.
- Incomplete attachments release received volumes when the sender leaves, the receiving connection closes, or no new volume arrives for 120 seconds. Resend the file. System notices follow the 500-message history limit and keep the scroll position while you read older messages.
- Concurrent usage reads retain the latest snapshot, preferring the higher total for equal timestamps. The cache is local to a Worker instance. Analytics delays can still allow usage above the guard.


Mobile chat tracks the height and offset of the visible area above the keyboard. Very short landscape views temporarily hide the folded idle call bar during typing. Pinch zoom remains under browser control.

On a phone, turn on video and tap the switch-camera button next to the camera, or switch in the preview settings. Support depends on the available lenses. The toolbar and device dialog follow the visible screen when you rotate or open the keyboard. Pinch zoom remains available. If joining shows a relay retry, leave the tab open. If both paths fail, try cellular data and check whether your proxy permits WebRTC and TCP 3478.

### Private and hybrid media

Deploy one or more independent gateways with local or private SFUs. Room owners continue to choose the transport. Operators may select private gateways only or permit metered cloud fallback from the Worker. Multiple paths share new meetings. Active calls renegotiate on failure and rotate media keys together. Direct P2P always needs fresh IP consent.

See [network separation, deployment and rollback](docs/private-media.en.md). Never include real inventories, credentials, addresses or deployment locations in source, screenshots or public documentation. Clients can observe the gateway IP. A private origin needs separate ingress. A server also acting as a gateway exposes its own IP.

### Optional Cloudflare Realtime setup

Direct calls work on Workers, Docker and standalone Node.js without managed credentials. The Cloudflare provider uses Worker-side TURN and SFU endpoints. Enable only the services you need and store credentials in [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

| Setting | Source and purpose |
| --- | --- |
| `CALL_HOST_ACCESS` | Restricted by default. Set to `public` to authorize all hosts and let admitted members start meetings under their room policy. Anyone can create a room and consume your allowance. A site access code is optional in public mode. |
| `CALL_ACCESS_CODE` | In restricted mode, share privately with trusted hosts. Generate a random 32–128 character value with a password manager using only ASCII letters, digits, underscores and hyphens. |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | The `uid` and `secret` returned when you [create a TURN key](https://developers.cloudflare.com/realtime/turn/generate-credentials/). |
| `SFU_APP_ID`, `SFU_APP_SECRET` | The App ID and App Secret from [SFU app setup](https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/). |

[The hosted instance](https://privacy.curvlabs.xyz/) uses public access. New deployments default to restricted access. Both policies require admission and short-lived, member-, meeting- and transport-scoped tickets. Each managed ticket lasts 55 minutes. Active authorized seats renew it before expiry and rotate sending keys. Expired seats cannot use the previous grant. Leaving or removal revokes site authorization for that ticket. Already issued TURN credentials can remain valid at the provider until expiry. Keep long-lived credentials out of clients, invitations and Git. Check `relay` and `sfu` at `/api/calls` and verify actual connectivity between devices.

### Cost and usage

Direct P2P uses no Realtime media egress. [Cloudflare Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) includes 1,000 GB per account per month shared by TURN and SFU, then $0.05/GB. Workers and Durable Objects have separate quotas.

**Operator access.** The hosted instance protects `/stats` and all descendants with a single Cloudflare Access application. Use an approved GitHub account or an allowlisted email with a one-time PIN and then enter the independent operator password. Signing out of the panel clears local credentials. Access sessions expire separately. Reload if Access expires. Chat requires no Access sign-in.

For self-hosting, configure Access separately from the repository. Create a [self-hosted application](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) for just your hostname and `/stats`. Use separate Allow policies for GitHub organization members and approved email addresses, each requiring its intended login method. Scope the HttpOnly cookie to this path. Check that the page, both management APIs and their assets are protected, while the root page and calling endpoints remain public. Cover any alternate hostnames. Without Access, the operator password is still required.

**Remaining capacity.** Managed video and screen sharing use the lower of the video and total limits. Voice uses the total limit. Hybrid mode also enforces its cloud ceiling. Read remaining hours by scenario. Direct P2P does not consume this egress allowance.

**Operator dashboard.** Open `/stats` on your own deployment. Verify the domain before entering the separate operator password for that deployment. The chat and call UI have no dashboard link. Check current usage, daily trends, projected charges and estimated meeting time. Duration estimates depend on the number of participants, bitrate and subscribed videos. Refresh manually or every 60 seconds. Browser alerts require permission and an open panel. Signing out clears the in-memory password.

Changing languages does not repeat an existing alert. Minute-by-minute monitoring continues while a node editor has focus. Unsaved node and SFU settings remain in panel memory during manual data refresh, automatic updates and language changes. Compare conflicting values against live settings before submitting. Discard changes, sign out or reload the page to clear drafts.

**Estimate meeting hours.** Choose P2P, TURN or SFU, then enter 2–16 people, minutes per meeting and the number of meetings. Compare audio only, one camera, all cameras, speaker view, one screen, two screens, and all cameras with screen sharing. Adjust voice, camera and screen bitrates and overhead. For example, ten callers listening to each other receive 90 audio streams in total. The dashboard uses receiver traffic to estimate whole-meeting hours until the overall threshold and the free allowance are reached. A lower video threshold may restrict video sooner.

Configure the first three settings below for monitoring. Store the operator password and analytics token as Worker Secrets. Setting a cycle day or a threshold alone also activates monitoring. Missing required settings will block new managed connections. Default Docker and standalone builds omit the dashboard. The managed Compose build includes a separate node panel.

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

**Usage protection.** Cloudflare mode defaults to 950 GB. Hybrid mode enforces the lowest of 900 GB, the deployment ceiling and the operator setting. The operator can select strict (800 GB), balanced (900 GB), extended (950 GB) or a custom integer up to the deployment ceiling. Only this numeric site-wide policy is persisted for budget control. Set a lower video limit to reserve capacity for voice.

With monitoring enabled, new TURN credentials, SFU sessions and SFU tracks require a successful usage check. A failed query blocks issuance. The cloud guard pauses cloud issuance. Self-hosted paths remain available. Hybrid tries cloud only after all local choices fail. The dashboard separates delivered TURN and SFU traffic by provider, infrastructure costs by anonymous server and switches by UTC hour and cause. Rejoining via direct mode requires fresh IP consent. Existing credentials, in-flight traffic and other sites can still consume the shared allowance. Unmonitored deployments have no automatic budget guard.

[GraphQL](https://developers.cloudflare.com/realtime/turn/analytics/) figures may be [sampled](https://developers.cloudflare.com/analytics/graphql-api/sampling/), delayed or include overlapping paths. Workers can cache snapshots for up to 30 seconds per instance. Invoices take precedence. Anonymous receive-side voice, camera and presentation counts cover the last five minute buckets in memory and may reset on eviction. They do not determine billing. A threshold cannot guarantee zero overage. Use direct mode only to avoid Realtime overage charges.

## Deployment

### Option 1: Cloudflare Workers (Recommended)

Use Node.js 22 as pinned in `.nvmrc` and a Cloudflare account. Clone and build first.

```bash
git clone https://github.com/Banezzz/VeilRoom.git
cd VeilRoom
npm ci
npm run build
```

Check `name` in `wrangler.toml` before the first deployment. For a new installation, choose an unused name such as `veilroom` to avoid overwriting an existing Worker. See the [upgrade notes](#upgrading-an-existing-deployment) for existing installations. Check your Wrangler account. For first use, sign in with `npx wrangler login`.

```bash
npx wrangler whoami
```

Deploy once you have verified the account.

```bash
npm run deploy
```

> Note: `wrangler.toml` binds static `ASSETS` and the `ChatRoom` Durable Object with `workers_dev = false` by default for custom-domain setups. Attach your custom domain/route or set `workers_dev = true` as needed.

You can also deploy continuously via **Cloudflare Workers Builds (GitHub integration)**:

1. Fork [Banezzz/VeilRoom](https://github.com/Banezzz/VeilRoom) and connect your own repository in the Cloudflare Workers dashboard. Match the project name to `name` in `wrangler.toml`.
2. Set the build command to `npm run build` and the deploy command to `npm run deploy`.
3. Attach a custom domain with HTTPS enabled (Cloudflare serves TLS 1.3 automatically).

### Option 2: Docker or Self-Hosted Node.js (`server/server.js`)

**Build and run with Docker (`node:22-alpine` builders + `alpine:3.21` minimal runtime, bundling `shared/`):**

```bash
git clone https://github.com/Banezzz/VeilRoom.git
cd VeilRoom
docker build -t veilroom .
docker run -d --name veilroom -p 8080:80 veilroom
```

Open [http://localhost:8080](http://localhost:8080). These commands build the image locally from source. You can also run the [Docker workflow](.github/workflows/docker-image.yml) manually in GitHub Actions to check the packaged page and license. It does not publish images.

**Standalone Node.js relay server (Node.js 22 ESM)**

Run from the repository root.

```bash
npm ci
npm run build:docker
cd server && npm ci && node server.js
```

`server/server.js` runs as an ES module (`"type": "module"`) with `ws@^8` and `../shared/relay-crypto-core.js`, listening on `127.0.0.1:8088` for WebSocket upgrades (full PQ v3 relay signaling and `clientId` / `selfId` metadata parity with `worker/index.js`). Put Nginx or Caddy in front to serve `dist/` and proxy WebSocket upgrades to `127.0.0.1:8088`.

> Note: Outside `localhost`, browsers require **HTTPS / WSS** for Web Cryptography API (`crypto.subtle`) access. Always terminate TLS at your reverse proxy when self-hosting.

### Option 3: Multiple self-hosted servers

Follow the [private media guide](docs/private-media.en.md) to provision independent ingress and private origins with a Worker or standalone controller. The operator panel at `/stats` uses a separate operator password and reports opaque node IDs and aggregate metrics. Admission limits use interface estimates. Set hard limits at the provider separately. Run `bash scripts/verify-private-media.sh` to exercise the isolated lab without production credentials.

### Upgrading an existing deployment

**VeilRoom** now lives in a standalone repository with the original Git history and version tags. Earlier pull requests and release notes remain in the previous repository. The hosted instance remains at [privacy.curvlabs.xyz](https://privacy.curvlabs.xyz/). Update `origin` below only if it points to this project's canonical repository. For your own fork, keep your `origin` and update `upstream` instead if it points here.

```bash
git remote -v
```

For an HTTPS checkout of the canonical repository, run the following commands.

```bash
git remote set-url origin https://github.com/Banezzz/VeilRoom.git
git fetch origin
```

- **Existing sites.** Keep your Worker name (the repository defaults to `nodecrypt`), `CHAT_ROOM` binding, migration history, domain and Secrets. No resource recreation or browser storage reset is needed. If using Workers Builds, check the connected repository and production branch.
- **Compatibility.** `client/js/NodeCrypt.js`, existing cryptographic protocol labels and browser storage keys remain unchanged to preserve key derivation, invitation decryption and preferences. Update any scripts that refer to the repository URL or the [verification guide path](.agents/skills/verify-veilroom/SKILL.md).
- **Verify.** Build and deploy as usual. The Worker's `/api/health` should return `{"ok":true}`. Join from two independent browser windows, exchange messages and test the chosen call mode. If monitoring is enabled, verify the cycle and threshold at your own `/stats`. End calls before reloading. Page messages and host recovery credentials do not survive a reload.

<a id="verify-build"></a>

## Verify a deployment

1. Choose **Verify build** at the bottom of the login page or under **Privacy & security** in a room (default shortcut `Alt + P`). Check the repository name against `Banezzz/VeilRoom`. **View commit** opens the exact source revision. At this point the page has only identified itself.
2. Choose **Compare with GitHub**. The browser checks the public commit status and main revision on GitHub and fetches about 13 MB of client files from this site. GitHub sees your IP, site origin, public repository and commit. Verification requests omit cookies, page paths, invitation fragments and room data. Opening the dialog alone makes no GitHub requests.
3. **Client files match** means the fetched manifest matches the SHA-256 published by GitHub Actions. The check compares file lengths and hashes and checks the page’s script and style references. The current main revision is checked separately. Open **Build run** to compare the digest. A different revision could reflect a deployment in progress or an older open tab. Missing evidence, rate limits and network errors do not count as a match. If files differ, pause sensitive sharing and recheck after ending the meeting and refreshing.

New Workers builds include a manifest template in the page. The browser verifier and CLI reconstruct the manifest from the same HTML response and check it against GitHub Actions and the actual assets. Independent requests to the legacy `/build-proof.json` endpoint can still straddle a rollout. An old open tab can report a version change until refreshed.

**Independent verification.** An altered page could fake its own result. For sensitive meetings, go directly to GitHub on another trusted device, review the code and build a clean checkout with Node 22. The command below checks the latest main. To check an earlier release, replace `main` in the switch command with an independently confirmed full commit ID. Supply only the site origin. Never paste an invitation.

```bash
git clone https://github.com/Banezzz/VeilRoom.git
cd VeilRoom
git switch --detach main
npm ci
npm run build
node scripts/verify-deployment.mjs https://privacy.curvlabs.xyz
```

The check covers the room page, scripts, styles, media processing components, models and other listed static files. Workers production pages authorize embedded startup code with build-time CSP hashes. Verification also checks the live script and stylesheet text. Docker uses external scripts and styles with subresource integrity (SRI) and up to three retries. This relies on trusted source, build infrastructure and GitHub records. It cannot attest everything already running in memory, third-party scripts, targeted responses, the operator dashboard, server behavior or logging. Compare safety numbers through an independent channel.

The room script includes QR, SFU and the encoded-frame worker. Denoising and blur assets use content-based paths under `/bundles/<hash>/effects/`. Deploy the Worker, the entire `dist/` directory and its generated `_headers` together. Avoid modifying HTML, injecting scripts or mixing headers from another build. A page from before this change can still request a retired asset on first rollout. Older tabs loading optional effects and explicit verification requests can still encounter version changes. Verification rejects a page or manifest marked with a different build and retries a limited number of times. Shared static files can pass across releases only if both their size and SHA-256 match the trusted manifest. A build header alone cannot authenticate a file. Retry after a deployment change and pause sensitive sharing if discrepancies persist.

**Self-hosting.** The [main workflow](.github/workflows/main.yml) calls [CI](.github/workflows/ci.yml). After success, an isolated job with `statuses: write` publishes the `VeilRoom / browser SHA-256` status. Enable Actions and those permissions on the public repository. Set the Workers Builds variable `VEILROOM_REPOSITORY` to your own `owner/repo` for production and previews, matching GitHub exactly. The build reads `WORKERS_CI_COMMIT_SHA`. Avoid edge injection and asset rewriting. Preview branches, unidentified builds and standalone Docker images may have no verifiable main record.

## Local Development & Verification

Use Node.js 22 and build static assets before starting the development server.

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

The [browser verification guide](.agents/skills/verify-veilroom/SKILL.md) covers evidence directories, live CSP auditing and local SFU verification.

GitHub Actions CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml), using Node 22 via `.nvmrc`) runs on every `pull_request` and `push` to `main`: `npm run verify:contract`, `npm run lint`, ESLint on `shared/` and unit tests, `npm test`, `npm run build`, and syntax and isolated startup checks for the standalone Node.js relay.

Use `npm run verify:e2e -- --voice --calls` to combine audio and video checks in a single local run.

Run `node scripts/verify-microphone.mjs` after building with `PLAYWRIGHT_MODULE` pointing to a Playwright installation with WebKit and Chromium. Set `CHROME_BIN` to use an installed Chrome. Synthetic input covers permission delays, interruption, silent input, retry and capture disposal. Check the physical microphone separately in iPhone Safari.

On macOS, run `node scripts/verify-compatibility.mjs "Desktop Safari"` and `node scripts/verify-compatibility.mjs iPhone` with Playwright 1.66.0 and WebKit 2405. Two separate browser processes use mock capture devices and verify a nominated host pair, audio energy and decoded video. This does not replace testing on an actual iPhone.

With the corresponding browsers installed, run `node scripts/verify-microphone.mjs firefox webkit chromium` for all three engines. Run `node scripts/verify-compatibility.mjs Firefox` to verify rising audio energy, decoded video frames and playback clocks at both ends. Headless Linux needs a working audio clock such as a virtual PulseAudio sink. Run `node tests/unit/local-effects-browser.js webkit` or substitute `firefox` to check denoising, mute and cleanup.

Run `node scripts/verify-compatibility.mjs --mixed` with `--upgrade` and `--camera-first` for both Firefox calling directions and listener upgrades. Use `--late-upgrade` only on networks where direct ICE times out before device permission. Firefox uses built-in fake devices in a disposable profile.

Also test Safari on an actual iPhone. Alternate speech and silence in preflight, then join a call, switch lenses, mute during permission prompts and return from the background. Have the other participant verify moving video and silence during mute. Check playback recovery and device release on leave. WebKit emulation does not exercise iOS hardware or system interruptions.

For optional local media checks after building, run `node tests/unit/local-effects-browser.js` with the test dependencies described in `tests/unit/call-sfu-browser.js`. Use synthetic sources. Keep actual media, credentials and invitations out of evidence.

## Security Recommendations

- **Use strong room passwords**: Use `Generate` or a high-entropy room password and share it through a trusted channel.
- **Verify 128-bit Safety Numbers**: For sensitive conversations, click a peer's shield icon and compare the 8-group Safety Number out-of-band to detect active MITM attacks.
- **Use modern browsers over HTTPS**: Keep browsers up to date and serve production deployments strictly over HTTPS / WSS.

## Project and license

[Banezzz](https://github.com/Banezzz) maintains VeilRoom at [Banezzz/VeilRoom](https://github.com/Banezzz/VeilRoom). The [ISC license](LICENSE) applies. Preserve the original copyright and permission notices when redistributing the software. See the [third-party notices](client/public/effects/NOTICE.txt) for bundled models and media components.
