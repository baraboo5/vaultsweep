# Build VaultSweep for Immich v4 and Unraid - Intent

## TaskIntentDraft

- Requested outcome: A verified Docker application that scans Immich v4 images through a local OpenAI-compatible vision endpoint, provides a private manual review queue, and moves only approved images to the Immich Locked Folder, with Unraid packaging and documentation.
- Goal: Implement the approved VaultSweep design and deliver a testable, installable project.
- Success evidence:
- Node tests pass including fake-service end-to-end scan/review/lock flow; Docker/Unraid assets and docs are present; no image bytes are persisted; lock is only sent after explicit approval.
- Stop condition: Done when every plan task is verified and remaining environment gaps are disclosed; blocked on missing authority, unexplained test failures, or incompatible discovered contract.
- Non-goals:
- Videos, auto-lock, unlock/delete, albums, multi-user, bundled model runtime, live Unraid deployment.
- Scope: Standalone Node.js 24 app, tests, Dockerfile, compose, Unraid template, GHCR workflow, docs in the empty workspace.
- Change kinds:
- new-application
- Risk hints:
- high: external asset mutation, credentials, untrusted model output, container deployment

## BaselineReadSetHint

- docs/aegis/plans/2026-12-19-vaultsweep-implementation.md
- Immich v4.0.0 server source: search.controller.ts, search.dto.ts, asset.controller.ts, asset.service.ts, asset-media.controller.ts

## BaselineUsageDraft

- Required baseline refs:
- docs/aegis/plans/2026-12-19-vaultsweep-implementation.md
- Immich v4.0.0 server source: search.controller.ts, search.dto.ts, asset.controller.ts, asset.service.ts, asset-media.controller.ts
- Acknowledged before plan:
- none
- Cited in plan:
- none
- Missing refs:
- docs/aegis/plans/2026-12-19-vaultsweep-implementation.md
- Immich v4.0.0 server source: search.controller.ts, search.dto.ts, asset.controller.ts, asset.service.ts, asset-media.controller.ts
- Advisory decision: needs-baseline-readback

## ImpactStatementDraft

- Compatibility boundary: Immich v4.x only; vision-capable OpenAI-compatible /chat/completions endpoint.
- Affected layers:
- web, worker, persistence, Immich adapter, OpenAI adapter, container packaging
- Owners:
- VaultSweep app server and worker
- Invariants:
- No Immich asset changes before manual approval; lock is recorded successful only after 2xx; errors never become safe; no image bytes persisted.
- Non-goals:
- Videos, auto-lock, unlock/delete, albums, multi-user, bundled model runtime, live Unraid deployment.

These records are Method Pack drafts / hints, not authoritative runtime decisions.
