# Encrypted File Transfer

Encrypted file transfer lets a user compress, split into 96 KB volumes, encrypt, and relay single files or multi-file archives to room peers, who then click Download to decompress via `fflate` blob workers, verify SHA-256 integrity, and save to disk.

## Sub-features

- `file-during-call` keeps chat attachments separate from encrypted live media, screen masks, virtual backgrounds, ballots, captions and annotations.
- `file-expiry` releases transfer buffers and closes previews when the corresponding message expires. Previously downloaded copies remain outside the application.
- `file-modal-open`: Clicking the paperclip attach button or dragging a file over the window opens `.file-upload-modal`.
- `file-queue-manage`: Users can add one or more files via `#file-upload-input` or drop zone, inspect names/total size, remove individual entries, clear all, or cancel (`Cancel`, close `×`, overlay click, or `Escape`).
- `single-file-small`: Uploading a small file (~2 KB) sends `file_start`, a single `file_volume`, and `file_complete`, then unlocks Bob's download button.
- `single-file-multivolume`: Uploading a larger incompressible file (~350 KB) splits into multiple 96 KB volumes batched within the 512 KB Worker frame cap and reassembles cleanly on the receiver.
- `multi-file-archive`: Selecting 2+ files bundles them into a custom manifest archive (`N files`) that extracts and downloads each original file upon receiver download click.
- `private-file-transfer`: Sending a file while `.chat-input-area.private-mode` is active encrypts and delivers the file only to the selected peer.

## How to get to it (user POV)

- During a meeting, open the existing chat drawer with `#call-chat` or collapse the meeting with `#call-toggle`. Select the standard attachment control. Screen sharing uses `#call-share` and never opens a file transfer.
- Click the attachment paperclip button (`.chat-attach-btn`) inside the chat composer.
- Drag any file from the OS over the chat window (triggers `.chat-attach-btn` automatically to open `.file-upload-modal`).
- Inside `.file-upload-modal`, click `.file-browse-btn` (backed by `<input type="file" id="file-upload-input" multiple>`) or drop files onto `#file-drop-zone`, then click `.file-upload-send-btn`.
- On the receiver side, wait for the transfer progress bar (`.file-progress-container`) to fade out and click the orange download icon button (`.file-download-btn`) inside the `.file-message` card.

## Driving it with verify-veilroom

Preconditions:

- `npm run verify:contract` passes (confirming `worker-src 'self' blob:` CSP and `Math.ceil(DEFAULT_VOLUME_SIZE * 2.5) <= MAX_WS_MESSAGE_BYTES`).
- Alice and Bob are both secured in the same room and visible in each other's `#member-list`.
- Bob's Chrome `BrowserContext` has `Browser.setDownloadBehavior` set to `allow` pointing to a disposable download directory.

- **Run automated small + multi-volume proof.** Execute `node .agents/skills/verify-veilroom/scripts/verify-e2e.mjs --evidence-dir /tmp/verify-veilroom-proof`. Confirm both `checks.smallFileTransfer.matched === true` (2048 B, 1 volume) and `checks.multiVolumeFileTransfer.matched === true` (358,400 B incompressible, 4 volumes).
- **Open upload modal and queue file.** Click `.chat-attach-btn` in Alice's tab and wait for `#file-upload-input`. Attach a real local file using CDP `DOM.setFileInputFiles` on `#file-upload-input`. Confirm `.file-item-name` displays the filename and `.file-upload-send-btn` transitions from disabled to enabled.
- **Cancel check (optional manual/extended check).** Queue a file and press `Escape` or click `.file-upload-cancel-btn`; confirm `.file-upload-modal` unmounts and no `.file-message` bubble is added to `#chat-area`.
- **Send and relay.** Click `.file-upload-send-btn`. Confirm Alice's `#chat-area` renders `.file-message` with matching `.file-name` (and NO visible download button for the sender) while Bob's `#chat-area` receives the `.file-message` card and unlocks `.file-download-btn` (`display !== 'none'` and `!disabled`).
- **Decompress, download, and verify bytes on disk.** Click `.file-download-btn` on Bob's `.file-message` card. Wait for the downloaded file to finish writing to Bob's download directory (no `.crdownload` suffix), then compute its byte length and SHA-256 in Node and verify exact equality with the uploaded file.
- **Check CSP and console cleanliness.** Confirm `0` `securitypolicyviolation` events (specifically verifying `fflate`'s async `deflate` / `inflate` `blob:` Web Workers are NOT blocked by CSP) and `0` uncaught exceptions.
- **Concurrent transfer.** In a synthetic video meeting, confirm the chosen sharing source with the camera still enabled. Open `#call-chat`, send both a public and a private attachment, and verify each recipient and file hash. Screen masking must not alter downloaded bytes or reveal filenames to other callers.
- **Independent lifecycles.** Stop sharing during a multi-volume transfer. With expiry off, verify that the transfer completes, the received SHA-256 matches and the camera remains available. Select a local virtual background and verify no chat attachment is created.
- **Verify attachment expiry.** Use read and send deadlines plus clear-on-leave. An in-progress transfer must not start a read countdown. Verify expired bubbles, thumbnail previews, associated upload/download buffers and unread badges are removed. Expiring an incomplete transfer must not leave a usable download button. Confirm a different room’s live transfer is unaffected.
- **Emergency exit.** With disposable files only, press `Alt+Shift+X` while a transfer and a synthetic meeting are active. Confirm all rooms disconnect, capture indicators clear and the login view returns. Never expect downloaded files to disappear from disk.
- **Proof.** Persist `report.json`, `alice.png`, and `bob.png` in `--evidence-dir`, confirming both file cards appear in Alice's and Bob's UI and exact SHA-256 hashes match on disk.

- **Scoped retry.** Simulate an interrupted send. Retry from the original sender after switching the current composer to another recipient. Only the original peer may receive the file. Changing group membership must require a fresh selection. Verify expiry clears the failed transfer and retry control.

- **Roster changes.** Delay file reading, admit a new peer and then resume. The sender must be asked to reselect. Repeat after retry and between volumes under backpressure. The new peer must not receive the original file or later volumes. Close and reopen the attachment picker inside 300 ms and confirm it remains usable.

## Gotchas

- File download tests deliberately write synthetic files to disk. Keep media tracks, keys, access codes and raw signaling out of file transfers, chat history and test artifacts.
- Never use compressible test data (like repeated `'A'` bytes) to verify multi-volume chunking: `fflate.deflate` compresses 350 KB of repeated bytes into a single ~1 KB volume and would never exercise multi-volume splitting or the 512 KB WebSocket frame cap. Always use `crypto.randomBytes(350 * 1024)`.
- Receiver `.file-download-btn` stays hidden until `file_complete` arrives AND a 200 ms fade-out delay finishes (`util.file.js`); poll for `getComputedStyle(btn).display !== 'none' && !btn.disabled` rather than clicking immediately after `file_start`.
- Senders intentionally never see `.file-download-btn` on their own sent file bubbles; only receivers get the download button.
- Multi-file archives trigger staggered sequential downloads (100 ms apart); wait for every manifest file to settle on disk before computing hashes.
- Exiting a room or selecting `Clear Chat & Cache` clears `window.fileTransfers` for that room (`cleanupRoomFileTransfers`), so verify downloads before clearing or exiting the room.
