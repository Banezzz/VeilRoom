# Room Controls, Settings, and Multi-Room Navigation

Room controls let a user join additional rooms in the same session, switch between active rooms with unread counters, exit a room while purging in-memory messages and transfers, customize language/dark mode/background theme/notifications in the settings sidebar, and open navigation drawers on narrow viewports.

## Sub-features

- `room-authority` gives the first meeting-capable arrival control over one active meeting. Host policy covers text-only rooms, meeting type, transport, approval, initial mute and sharing.
- `call-kind` supports 12 audio-only or 4 video participants over direct or TURN and 16 over SFU. Camera state does not affect these limits.
- `preflight` covers local camera preview, microphone and output tests, listen-only and join-muted behavior.
- `meeting-layout` covers gallery, speaker, presentation, full screen, pinned tiles, compact chat and the meeting chat drawer.
- `meeting-controls` covers requests, admission, transfer, removal, mute requests, lock, end, hands, reactions, local captions and live whiteboard.
- `screen-share` covers independent camera, microphone, presentation and optional shared audio roles.
- `recovery` covers quality changes, reconnect feedback, ICE restart and SFU subscription recovery.
- `call-cleanup` releases devices and connections on hangup, room changes, signaling loss, offline or page exit.
- `usage-dashboard` shows account-wide estimated TURN and SFU egress with a separate operator code.
- `multi-room-join`: Clicking `Enter a Room` in the sidebar opens `#login-form-modal` (complete with `#togglePasswordBtn-modal` password visibility toggle and `#randomNodeBtn-modal` random `room-xxxxxx` generator) so one user can participate in multiple encrypted rooms simultaneously.
- `duplicate-room-guard`: Attempting to join a room name already open in the session blocks submission and displays `Room already exists` under `#roomName-modal`.
- `room-switch-and-unread`: Clicking rooms in `#room-list` swaps `#main-header`, `#chat-area`, and `#member-list`; incoming messages in inactive rooms increment `.room-unread-badge` (capped at `99+`) and reset to `0` on switch.
- `clear-chat-and-cache`: Selecting `Clear Chat & Cache` (`.more-menu-item[data-action="clear"]`) from `#more-btn` clears the active room's in-memory messages and cached file transfers without disconnecting.
- `room-exit`: Selecting `Exit` (`.more-menu-item[data-action="exit"]`) from `#more-btn` disconnects the active room's WebSocket, purges its messages and `window.fileTransfers`, and either switches to the remaining room or reloads to the login screen when leaving the last room.
- `settings-sidebar`: Clicking `#settings-btn` slides in `#settings-sidebar` with Desktop Notifications (`#settings-notify`), Sound Notifications (`#settings-sound`), Language (`#settings-language`: `en`/`zh`), Dark Mode (`#settings-dark-mode`), and Background Theme picker (`#theme-selector`).
- `mobile-drawers`: At viewport widths `<= 768px`, `#mobile-menu-btn` opens `#sidebar` and `#mobile-info-btn` opens `#rightbar` with dimming masks (`#mobile-sidebar-mask`, `#mobile-rightbar-mask`).

## How to get to it (user POV)

- For a new room use `#room-mode` and `#room-kind` in the room settings dialog. In an idle room the host can also expand `#call-toggle`, set `#call-kind`, `#call-mode`, `#call-default-muted`, `#call-allow-share` and `#call-approval`, then save changes with `#call-configure`.
- With approval enabled, use `#call-request` as a guest. The host opens `#call-people` and uses the member row's `data-op` controls. Host authorization uses `#call-access` for managed transports. All direct callers use `#call-consent`. Select `#call-setup-devices`, `#call-listen` or `#call-start-muted` before `#call-join`.
- In a meeting use `#call-chat`, `#call-people`, `#call-devices`, `#call-share-options`, `#call-hand`, `#call-react`, `#call-board` and `#call-captions`. Use `#call-leave` to hang up individually or `#call-end` as host to end for everyone.
- Operators open `/stats` on the main site and enter the independent usage code. Neither room join nor a separate hostname is required.
- Click `.join-room` (`Enter a Room`) in `#sidebar` to open `.login-modal` (`#login-form-modal`), fill `#userName-modal`, `#roomName-modal`, `#password-modal` (optionally using `#togglePasswordBtn-modal` or `#randomNodeBtn-modal`), and click `.login-btn` (or `.login-modal-close` to dismiss).
- Click any `.room` item in `#room-list` to switch active rooms.
- Click `#more-btn` in `#main-header` and choose `Clear Chat & Cache` (`.more-menu-item[data-action="clear"]`) to purge local room messages/cache, or `Exit` (`.more-menu-item[data-action="exit"]`) to leave the active room.
- Click the gear icon `#settings-btn` in `#sidebar` to open `#settings-sidebar`; close it via `#settings-back-btn` or clicking outside the panel.
- Resize the browser window to `<= 768px` width and tap `#mobile-menu-btn` or `#mobile-info-btn` to open left/right drawers, then tap the mask to close.

## Driving it with verify-nodecrypt

Preconditions:

- NodeCrypt passes `verify-e2e.mjs --doctor-only` and Alice has joined an initial room (`RoomA`).

- **Join a second room via modal.** Click `.join-room` in `#sidebar`, confirm `#login-form-modal` appears with `#togglePasswordBtn-modal` and `#randomNodeBtn-modal`, fill `#userName-modal`, `#roomName-modal` (`RoomB`), and `#password-modal`, and click `.login-modal .login-btn`. Confirm `#room-list` shows two `.room` items (`#RoomA` and `#RoomB`) and `#main-header .group-title` switches to `#RoomB`.
- **Trigger duplicate-room guard.** Click `.join-room`, enter `RoomA` (case-insensitive) in `#roomName-modal`, and submit. Confirm submission is rejected with `Room already exists` and `#room-list` still has two rooms. Close `.login-modal-close`.
- **Verify unread badge & room switch.** While Alice's active room is `RoomB`, have Bob send a text message in `RoomA`. Confirm Alice's `#RoomA` item in `#room-list` shows `.room-unread-badge` with `1`. Click `#RoomA` in `#room-list`; confirm the unread badge disappears, `#main-header` shows `#RoomA`, and Bob's message is visible in `#chat-area`.
- **Exercise settings sidebar.** Click `#settings-btn`; confirm `#settings-sidebar.open` becomes visible (`display: flex`). Toggle `#settings-dark-mode`, switch `#settings-language` to `zh` and back to `en`, and click a different `.theme-item` in `#theme-selector`. Confirm `localStorage.getItem('settings')` and the DOM theme/color classes update, then click `#settings-back-btn` to close `#settings-sidebar`.
- **Exit active room.** Click `#more-btn`, then click `.more-menu-item[data-action="exit"]`. Confirm `RoomA` is removed from `#room-list` and Alice returns to `RoomB` (and on exiting the last remaining room, the page reloads cleanly back to `#login-container`).
- **Verify mobile viewport drawers.** Call CDP `Emulation.setDeviceMetricsOverride({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true })`, confirm `#mobile-menu-btn` and `#mobile-info-btn` become visible (`display: flex`), click `#mobile-menu-btn` to verify `#sidebar.mobile-open`, then click `#mobile-sidebar-mask` to close.
- **Verify meeting authority.** Load a fresh room as Alice, then join as Bob with different settings. Only Alice can start. Try two simultaneous starts with delayed signaling and verify one authoritative meeting ID, consistent type and unchanged policy. For auto with both providers, test the SFU boundaries of five secured members for voice and three for video. Later arrivals must not trigger a mode switch.
- **Check admission.** With approval enabled, request entry as Bob. Deny, request again, then approve. Check that a locked meeting cannot gain a new caller. Ask Bob to mute and test both responses. Kick Bob and verify chat still works but the revoked ticket cannot request new managed sessions. Only the host can end the meeting or hand off to an admitted peer.
- **Check the one-time host proof.** Disconnect the host while another member stays. Reconnect the same page within 20 seconds and verify host recovery. Test a late close on the previous connection, an invalid proof and a recovery past the grace window. Verify transfer after synchronization, explicit transfer and immediate handoff on deliberate room exit. An empty room must retain no prior authority.
- **Check devices.** Use synthetic sources for `#call-test-mic`, `#call-test-speaker`, `#call-test-net` and `#call-preview-video`. Close setup while a device grant is pending. No preview or test track should be published. The network test measures a same-origin health request. For actual media latency inspect WebRTC stats. Check output switching only where supported. Listen-only must not request the microphone. Start-muted must prevent sending speech.
- **Verify an audio-only meeting.** On the default local build run `npm run verify:e2e -- --voice`. Expect ten participants with nine audible incoming directions each and no video tracks. Confirm that guests cannot change mode or enable screen sharing.
- **Verify video and independent presentation.** Run `npm run verify:e2e -- --calls` locally. Start with the camera enabled and share a synthetic display. Check that camera and screen coexist and a second presenter cannot take over. Exercise `#call-pause`, `#call-replace` and `#call-stop-share`. Camera state must survive stopping the share. Confirm explicit audio opt-in and graceful behavior when a source supplies no audio.
- **Switch layouts and collaborate.** Try gallery (`#call-focus`), speaker, presentation, pin, zoom, full screen, and collapsed chat. Use `Alt+A/V/S/H/C` outside text fields and verify no meeting shortcut fires in the composer. Check hand and reaction visibility. Send a synthetic board stroke before a late arrival. Confirm the late arrival sees only subsequent strokes. Test [caption and blur privacy](share-link-and-privacy.md).
- **Verify recovery and cleanup.** Observe the reconnect indicator, remote media and decoded audio after interrupting the selected media transport. Check bitrate/visibility changes via browser stats and the optional browser suites. Confirm signaling loss, hangup, offline, room switch and late permissions all release devices without a silent transport downgrade.
- **Verify usage and protection separately.** For a disposable Worker with deterministic data, test UTC cycle day 31 across February. At 875 GB used, a video threshold of 800 GB and overall threshold of 900 GB should block new managed video and leave 125 GB free, including 25 GB before the overall guard. Check explicit voice admission, zero thresholds, missing analytics, session closure and continued chat. Confirm that direct mode always requires consent.
- **Verify operator feedback.** Check the daily chart, site and account totals, projections, default quality, manual refresh, 60-second updates and the 30-second isolate cache. Test browser notification permission on and off while the page is open. Cover 80% of the guard, forecast overrun and anomalous daily traffic. A reset of the in-memory five-minute RTP samples must not reset account usage.
- **Proof.** Capture before/after screenshots and `localStorage` settings snapshot in `--evidence-dir`.

## Gotchas

- Closing the camera does not change call type. Test capacity with a fresh call after all participants leave. A local usage fixture tests admission policy only. Billing and the shared free allowance span the whole Cloudflare account.
- `settings` changes persist in `localStorage` (`settings` and `nodecrypt-color-mode`), so always test inside disposable Chrome `BrowserContext`s or clean profiles so theme/language state does not leak across runs.
- Desktop notifications (`#settings-notify`) and sound notifications (`#settings-sound`) are mutually exclusive: enabling one automatically unchecks the other, and `#settings-notify` triggers `window.alert()` if browser Notification permission is denied.
- Changing `#settings-language` re-renders `#settings-content` asynchronously after a 100 ms `setTimeout`; re-query elements inside `#settings-sidebar` after switching language rather than reusing stale DOM references.
- Clicking a `.theme-item` ignores clicks held longer than `200 ms` (`CLICK_MAX_DURATION`) or accompanied by mouse movement `> 5 px` (`MOUSE_DRAG_THRESHOLD`); use clean synthetic clicks without drag movement.
- Exiting the **last** open room calls `location.reload()`, which destroys the current JS execution context and navigates back to the login page.
