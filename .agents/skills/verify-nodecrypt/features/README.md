# NodeCrypt Feature Map (User-POV Verification Index)

This directory maps NodeCrypt's user-facing journeys so any coding agent can verify real application behavior after code changes without relying on mocks or build-only checks.

## Execution Rules

- Always run verification against an isolated local `wrangler dev` instance (ephemeral port + disposable `--persist-to` state dir) or an explicitly targeted deployment URL via `--url`, with isolated Chrome `BrowserContext`s.
- Keep objective proof for every verified path (HTTP headers/responses, `report.json`, SHA-256 disk comparisons, and PNG screenshots).
- If an entry point or precondition cannot be reached, report the exact command attempted and the unmet precondition—never substitute a different path and report green.

## Feature File Contract

Every feature document in this directory opens with an `H1` title and a brief user-visible behavior summary, followed by four required `H2` sections in order:

1. `Sub-features` — short IDs enumerating each user-observable capability.
2. `How to get to it (user POV)` — every real user-reachable entry point.
3. `Driving it with verify-nodecrypt` — opens with `Preconditions:`, followed by labeled action/command/outcome bullets.
4. `Gotchas` — real behavioral boundaries and traps that can cause false positives or state pollution.

## Feature Index

- [join-and-messaging.md](join-and-messaging.md): First-visit welcome wizard, random room generation (`room-xxxxxx`) and login password visibility toggle, joining a PQ hybrid encrypted room (`X25519 + ML-KEM-768 · AES-256-GCM`), Safety Number parity, public and 1-to-1 private messaging, message copy, emoji picker, and inline images.
- [file-transfer.md](file-transfer.md): Single-file and multi-file archive upload, chunked 96 KB volume relay, download decompression via `fflate` blob workers, and SHA-256 integrity verification.
- [share-link-and-privacy.md](share-link-and-privacy.md): AES-GCM encrypted share links (with `readOnly` password lock & toggle hiding), legacy plaintext link warnings, PQ Safety Number verification modal, Security Architecture modal, HTTP security headers/CSP, WebSocket origin enforcement, and screenshot/print deterrents.
- [room-controls.md](room-controls.md): Multi-room navigation (`Enter a Room` modal with password toggle), unread badges, duplicate-room guards (`Room already exists`), `Clear Chat & Cache` and room exit cleanup, settings sidebar (language, dark mode, themes, notifications), and mobile drawer navigation.
