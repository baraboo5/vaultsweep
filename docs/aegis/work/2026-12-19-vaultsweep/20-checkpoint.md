# Build VaultSweep for Immich v4 and Unraid - Checkpoint

## Current Checkpoint

- Current todo: Task 7: README, runbook, final verification and closeout
- Active slice: task-7-docs-final
- Completed todos:
- Task 6: container and Unraid packaging
- Evidence refs:
- task-6: XML/YAML/shell validated; no container runtime
- Blocked on: none
- Next step: Write README and operations docs, run final full verification, inspect git/docs, and close out honestly with unverified deployment and model-accuracy limits.

## Recent Checkpoint History

## Checkpoint Update

- Current todo: Task 6: Docker, Compose, Unraid template, publish workflow
- Active slice: task-6-packaging
- Completed todos:
- Task 5: end-to-end harness and browser/UI smoke check
- Evidence refs:
- task-5: 46 tests + headless UI smoke passed
- Blocked on: none
- Next step: Create container runtime files, Unraid XML, env example, and GHCR workflow; validate what the environment permits.
## Checkpoint Update

- Current todo: Task 5: end-to-end harness and browser/UI smoke check
- Active slice: task-5-e2e
- Completed todos:
- Task 4: authenticated web app and review UI
- Evidence refs:
- task-4: 10 tests passed; 44 total
- Blocked on: none
- Next step: Add fake-service end-to-end test, run seeded local app smoke check, and inspect rendered UI.
## Checkpoint Update

- Current todo: Task 4: authenticated web app and review UI
- Active slice: task-4-web-ui
- Completed todos:
- Task 1: project skeleton, configuration, and SQLite storage
- Task 2: Immich and OpenAI-compatible model adapters
- Task 3: scan worker, review state transitions, and recovery
- Evidence refs:
- task-3: 9 tests passed; 34 total
- Blocked on: none
- Next step: Implement auth, HTTP routes, HTML pages, static assets, and web tests.
## Checkpoint Update

- Current todo: Task 3: scan worker, review transitions, and recovery
- Active slice: task-3-worker-store
- Completed todos:
- Task 1: project skeleton, configuration, and SQLite storage
- Task 2: Immich and OpenAI-compatible model adapters
- Evidence refs:
- task-2: 16 tests passed
- Blocked on: none
- Next step: Implement store, worker, lock transitions, and restart recovery with tests.
## Checkpoint Update

- Current todo: Task 2: Immich and OpenAI-compatible model adapters
- Active slice: task-2-adapters
- Completed todos:
- Task 1: project skeleton, configuration, and SQLite storage
- Evidence refs:
- task-1: 9 tests passed
- Blocked on: none
- Next step: Implement and test Immich v4 and model adapters.

## DriftCheckDraft

- Scope status: Task 6 within approved packaging scope; GHCR image and Unraid owner placeholders are documented and require user registry/repo
- Compatibility status: Dockerfile target node:24-bookworm-slim and gosu verified from public metadata; actual container build still unverified
- Retirement status: No alternative runtime path added
- New risk signals:
- No Docker runtime and no published image/registry namespace; README must state the GHCR owner placeholder and the exact publish/import steps.
- Advisory decision: continue

## DriftCheckDraft

- Scope status: Task 2 within approved adapter scope; owner-scoping added via user.read after verifying Immich v4 partner-search behavior
- Compatibility status: Immich v4 structured search/media/PATCH contract encoded; older versions explicitly rejected
- Retirement status: No legacy compatibility path
- New risk signals:
- Immich v4 search includes partner timeline assets by default; /users/me owner check prevents touching partner-owned images and adds user.read to the least-privilege key.
- Advisory decision: continue

## DriftCheckDraft

- Scope status: Task 3 matches the approved worker/persistence boundary
- Compatibility status: Lock intent persisted before idempotent PATCH; errors never treated as safe
- Retirement status: No fallback or legacy state path introduced
- New risk signals:
- none
- Advisory decision: continue

## DriftCheckDraft

- Scope status: Task 4 matches approved server-rendered private review UI scope
- Compatibility status: Browser features use no inline script/style under CSP; all actions use authenticated same-origin APIs
- Retirement status: No parallel UI or legacy route introduced
- New risk signals:
- none
- Advisory decision: continue

## DriftCheckDraft

- Scope status: Task 5 matches approved verification scope; demo screenshots use illustrated placeholders and are clearly labelled
- Compatibility status: UI verified in real headless browser; real Unraid/Immich/model still unverified
- Retirement status: Smoke script is an optional verification tool, not a product path
- New risk signals:
- none
- Advisory decision: continue
