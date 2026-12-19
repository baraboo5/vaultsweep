# Build VaultSweep for Immich v4 and Unraid - Checkpoint

## Current Checkpoint

- Current todo: Task 3: scan worker, review transitions, and recovery
- Active slice: task-3-worker-store
- Completed todos:
- Task 1: project skeleton, configuration, and SQLite storage
- Task 2: Immich and OpenAI-compatible model adapters
- Evidence refs:
- task-2: 16 tests passed
- Blocked on: none
- Next step: Implement store, worker, lock transitions, and restart recovery with tests.

## Recent Checkpoint History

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

- Scope status: Task 2 within approved adapter scope; owner-scoping added via user.read after verifying Immich v4 partner-search behavior
- Compatibility status: Immich v4 structured search/media/PATCH contract encoded; older versions explicitly rejected
- Retirement status: No legacy compatibility path
- New risk signals:
- Immich v4 search includes partner timeline assets by default; /users/me owner check prevents touching partner-owned images and adds user.read to the least-privilege key.
- Advisory decision: continue
