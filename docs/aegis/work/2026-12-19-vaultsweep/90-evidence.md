# Build VaultSweep for Immich v4 and Unraid - Evidence


## EvidenceBundleDraft: task-1-skeleton-storage

- Artifact key: task-1
- Slice ID: task-1-skeleton-storage
- Type: test
- Source: node --test --test-isolation=none test/config.test.js test/db.test.js
- Summary: 9/9 tests passed: config normalization/validation and SQLite schema/constraints/transaction.
- Verifier: lead agent, fresh local execution
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-2-adapters

- Artifact key: task-2
- Slice ID: task-2-adapters
- Type: test
- Source: node --test --test-isolation=none test/immich.test.js test/model.test.js
- Summary: 16/16 adapter tests passed: Immich v4 diagnostics, owner/predicate filtering, media streaming, minimal PATCH; model request shape, JSON parsing, conservative verdict mapping, error classification/redaction.
- Verifier: lead agent, fresh local execution
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-3-worker-store

- Artifact key: task-3
- Slice ID: task-3-worker-store
- Type: test
- Source: node --test --test-isolation=none test/worker.test.js
- Summary: 9/9 worker tests passed (34/34 total so far): scan paging, no-lock-before-approval, idempotent review/lock transitions, failure visibility/retry, incremental/policy/force rescan, pause/resume/cancel, cursor-loop rejection, and restart reconciliation.
- Verifier: lead agent, fresh local execution
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-4-web-ui

- Artifact key: task-4
- Slice ID: task-4-web-ui
- Type: test
- Source: node --test --test-isolation=none test/auth.test.js test/server.test.js
- Summary: 10/10 auth+server tests passed (44 total): hashed sessions, expiry/rotation/throttling, escaped queue rendering, blurred thumbnails, protected previews, same-origin mutation guards, review/scan APIs, diagnostics, logout.
- Verifier: lead agent, fresh local execution
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-5-e2e

- Artifact key: task-5-e2e
- Slice ID: task-5-e2e
- Type: test
- Source: node --test --test-isolation=none
- Summary: 46/46 tests passed including fake Immich/OpenAI E2E: scan, queue, keep, explicit-lock-only writes, restart persistence, incremental scan, lock failure/retry, no image files stored.
- Verifier: lead agent, fresh local execution
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-5-ui-smoke

- Artifact key: task-5-ui-smoke
- Slice ID: task-5-ui-smoke
- Type: manual
- Source: node scripts/ui-smoke.js with local headless Edge (sandbox escalation for browser IPC)
- Summary: Seeded real server exercised in headless browser: blurred thumbs default, reveal transition to filter none, selection enables bulk action, lock confirmation dialog, Keep reload decrements queue, diagnostics render, mobile 390px has no horizontal overflow; 7 screenshots captured.
- Verifier: lead agent, fresh headless browser execution
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-6-packaging

- Artifact key: task-6-packaging
- Slice ID: task-6-packaging
- Type: validation
- Source: python xml.etree + PyYAML parse + bash -n + registry/package metadata lookup
- Summary: Unraid XML parsed (13 Config entries); compose and workflow YAML parsed with expected keys; docker-entrypoint.sh passed bash -n; gosu is in Debian bookworm amd64/arm64 and node:24-bookworm-slim tag exists multi-arch. No Docker/Podman runtime exists here, so image build/run and live GHCR publish/Unraid import remain unverified.
- Verifier: lead agent, fresh local validation + registry/doc lookup
- Evidence status: evidence-finalized

## EvidenceBundleDraft: task-7-docs-final

- Artifact key: task-7-final
- Slice ID: task-7-docs-final
- Type: verification
- Source: node --test --test-isolation=none; node scripts/ui-smoke.js (headless Edge); README local-link check; git diff --check
- Summary: Final rerun after README/copy/polling changes: 46/46 tests passed, headless UI smoke passed and refreshed 7 screenshots, all 12 local README links exist, diff whitespace check clean. Remaining gaps are environmental: no Docker runtime, no live Unraid/Immich/model endpoint, no published GHCR image or namespace.
- Verifier: lead agent, fresh local execution
- Evidence status: evidence-finalized
