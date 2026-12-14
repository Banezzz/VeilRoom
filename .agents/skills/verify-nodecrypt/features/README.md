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

- [join-and-messaging.md](join-and-messaging.md) covers creation policy, host-only starts, invitations, chat during calls, the first-visit welcome wizard, random room generation (`room-xxxxxx`) and login password visibility toggle, joining a PQ hybrid encrypted room (`X25519 + ML-KEM-768 · AES-256-GCM`), Safety Number parity, public and 1-to-1 private messaging, message copy, emoji picker, and inline images.
- [file-transfer.md](file-transfer.md) covers concurrent attachment and screen sharing, file and media separation during calls, single-file and multi-file archive upload, chunked 96 KB volume relay, download decompression via `fflate` blob workers, and SHA-256 integrity verification.
- [share-link-and-privacy.md](share-link-and-privacy.md) covers device permissions, IP consent, role-bound media tickets, local-only captions, code isolation, AES-GCM encrypted share links (with `readOnly` password lock & toggle hiding), legacy plaintext link warnings, PQ Safety Number verification modal, Security Architecture modal, HTTP security headers/CSP, WebSocket origin enforcement, and screenshot/print deterrents.
- [room-controls.md](room-controls.md) covers host handoff, admission, device preview, meeting layouts, live collaboration, independent presentation tracks, network recovery, call teardown, operator checks at `/stats`, multi-room navigation (`Enter a Room` modal with password toggle), unread badges, duplicate-room guards (`Room already exists`), `Clear Chat & Cache` and room exit cleanup, settings sidebar (language, dark mode, themes, notifications), and mobile drawer navigation.
