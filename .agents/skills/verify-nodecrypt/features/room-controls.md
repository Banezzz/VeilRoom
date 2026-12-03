# Room Controls, Settings, and Multi-Room Navigation

Room controls let a user join additional rooms in the same session, switch between active rooms with unread counters, exit a room while purging in-memory messages and transfers, customize language/dark mode/background theme/notifications in the settings sidebar, and open navigation drawers on narrow viewports.

## Sub-features

- `multi-room-join`: Clicking `Enter a Room` in the sidebar opens `#login-form-modal` (complete with `#togglePasswordBtn-modal` password visibility toggle and `#randomNodeBtn-modal` random `room-xxxxxx` generator) so one user can participate in multiple encrypted rooms simultaneously.
- `duplicate-room-guard`: Attempting to join a room name already open in the session blocks submission and displays `Room already exists` under `#roomName-modal`.
- `room-switch-and-unread`: Clicking rooms in `#room-list` swaps `#main-header`, `#chat-area`, and `#member-list`; incoming messages in inactive rooms increment `.room-unread-badge` (capped at `99+`) and reset to `0` on switch.
- `clear-chat-and-cache`: Selecting `Clear Chat & Cache` (`.more-menu-item[data-action="clear"]`) from `#more-btn` clears the active room's in-memory messages and cached file transfers without disconnecting.
- `room-exit`: Selecting `Exit` (`.more-menu-item[data-action="exit"]`) from `#more-btn` disconnects the active room's WebSocket, purges its messages and `window.fileTransfers`, and either switches to the remaining room or reloads to the login screen when leaving the last room.
- `settings-sidebar`: Clicking `#settings-btn` slides in `#settings-sidebar` with Desktop Notifications (`#settings-notify`), Sound Notifications (`#settings-sound`), Language (`#settings-language`: `en`/`zh`), Dark Mode (`#settings-dark-mode`), and Background Theme picker (`#theme-selector`).
- `mobile-drawers`: At viewport widths `<= 768px`, `#mobile-menu-btn` opens `#sidebar` and `#mobile-info-btn` opens `#rightbar` with dimming masks (`#mobile-sidebar-mask`, `#mobile-rightbar-mask`).

## How to get to it (user POV)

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
- **Proof.** Capture before/after screenshots and `localStorage` settings snapshot in `--evidence-dir`.

## Gotchas

- `settings` changes persist in `localStorage` (`settings` and `nodecrypt-color-mode`), so always test inside disposable Chrome `BrowserContext`s or clean profiles so theme/language state does not leak across runs.
- Desktop notifications (`#settings-notify`) and sound notifications (`#settings-sound`) are mutually exclusive: enabling one automatically unchecks the other, and `#settings-notify` triggers `window.alert()` if browser Notification permission is denied.
- Changing `#settings-language` re-renders `#settings-content` asynchronously after a 100 ms `setTimeout`; re-query elements inside `#settings-sidebar` after switching language rather than reusing stale DOM references.
- Clicking a `.theme-item` ignores clicks held longer than `200 ms` (`CLICK_MAX_DURATION`) or accompanied by mouse movement `> 5 px` (`MOUSE_DRAG_THRESHOLD`); use clean synthetic clicks without drag movement.
- Exiting the **last** open room calls `location.reload()`, which destroys the current JS execution context and navigates back to the login page.
