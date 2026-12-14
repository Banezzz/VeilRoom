# NodeCrypt Feature Map (User-POV Verification Index)

This directory maps NodeCrypt's user-facing journeys so any coding agent can verify real application behavior after code changes without relying on mocks or build-only checks.

## Execution Rules

- Always run verification against an isolated local `wrangler dev` instance (ephemeral port + disposable `--persist-to` state dir) or an explicitly targeted deployment URL via `--url`, with isolated Chrome `BrowserContext`s.
- Keep objective proof for every verified path. Use synthetic sources for call evidence and disposable files for download checks. Exclude service secrets, access codes, private invitations, raw signaling, account identifiers and real media.
- The [local verification harness](../SKILL.md#encrypted-room-calls) supports `--voice`, `--calls` or both together. Verify the host and guest paths using separate contexts. Label any local SFU or TURN substitute explicitly. Check the operator dashboard separately.
- If an entry point or precondition cannot be reached, report the exact command attempted and the unmet precondition—never substitute a different path and report green.

## Feature File Contract

Every feature document in this directory opens with an `H1` title and a brief user-visible behavior summary, followed by four required `H2` sections in order:

1. `Sub-features` — short IDs enumerating each user-observable capability.
2. `How to get to it (user POV)` — every real user-reachable entry point.
3. `Driving it with verify-nodecrypt` — opens with `Preconditions:`, followed by labeled action/command/outcome bullets.
4. `Gotchas` — real behavioral boundaries and traps that can cause false positives or state pollution.

## Feature Index

- [join-and-messaging.md](join-and-messaging.md) covers room policy, member-initiated calls, direct and managed admission, encrypted chat and private messages, expiration, the welcome wizard and random room credentials.
- [file-transfer.md](file-transfer.md) covers encrypted files and archives, 96 KB volumes, SHA-256 integrity, expiry, preview and cache cleanup and concurrent screen sharing.
- [share-link-and-privacy.md](share-link-and-privacy.md) covers timed and single-use invitations, local QR generation, legacy links, role separation, privacy and emergency controls, local effects, CSP and identity verification.
- [room-controls.md](room-controls.md) covers meeting lifecycle, dual presentations, local processing, audio controls, collaboration, picture-in-picture, PWA installation, cost policies, room switching and preferences.
