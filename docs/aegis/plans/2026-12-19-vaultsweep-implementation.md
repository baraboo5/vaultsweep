# VaultSweep implementation plan

**Status:** Approved for implementation (2026-12-19)  
**Approved basis:** The user approved the VaultSweep design in conversation after choosing (1) a private review screen in this app, (2) an Immich v4.x compatibility target, and (3) manual approval before any asset is moved to Locked.

## Goal

Deliver a self-hostable, single-container Docker application for Unraid that scans images in the user’s Immich v4 library through a local OpenAI-compatible vision model, collects `nsfw` and `uncertain` results in one password-protected review screen, and moves only user-approved images into Immich’s Locked Folder through Immich’s API.

## Success evidence

- A new install can set a password, connect to Immich and the local model endpoint, and run an incremental scan.
- Before approval, the app has not changed any Immich asset.
- Flagged and uncertain images appear in the review queue with thumbnails served through the app, verdict, confidence, categories, and reason.
- Approving an image sends `PATCH /api/assets` with `{ ids, visibility: "locked" }` and records success only after Immich returns 2xx. Keeping an image performs no Immich write.
- API/model/network failures become visible, retryable states and never become `safe`.
- Restarting the container preserves scan results, review decisions, and pending work without reanalyzing completed assets.
- Automated tests cover the end-to-end flow against fake Immich and OpenAI-compatible servers.
- The repository contains a Dockerfile, compose file, Unraid template, environment example, GHCR publishing workflow, and setup/runbook documentation.

## Architecture

- **One Node.js process, zero runtime dependencies:** built-in `http`, `fetch`, `crypto`, `node:sqlite`, and `node:test`. Server-rendered HTML with small vanilla-JS enhancements and plain CSS; no build step or npm install in the runtime image.
- **`/config` persistence:** SQLite database (`vaultsweep.db`) for asset metadata, analysis results, scan state, review state, sessions, and settings-independent history. No image bytes are written to disk.
- **Background worker loop:** sequential analysis and lock processing. Scans first enumerate eligible image metadata through Immich v4 search cursor pagination, then analyze pending assets one at a time. Lock requests are prioritized over new analysis work.
- **Immich adapter:** `POST /api/search/metadata` with the v4 structured filter and cursor; `GET /api/assets/{id}/thumbnail?size=preview`; `PATCH /api/assets`; `GET /api/api-keys/me` for permission diagnostics. It never accesses the database or media filesystem.
- **Owner scoping:** Immich v4 metadata search includes timeline-visible partner assets. The adapter calls `GET /api/users/me` and retains only assets whose `ownerId` matches the API key’s user, so partner-owned images are neither analyzed nor eligible for lock. This requires `user.read` in addition to the three asset permissions.
- **Model adapter:** OpenAI-compatible `POST {OPENAI_BASE_URL}/chat/completions` with a system policy prompt, a text instruction, and one base64 `image_url` data URL. The response is parsed and validated as strict JSON; malformed or ambiguous output is an error, not `safe`.
- **Review surface:** login, dashboard/setup status, queue, history, and scan controls. State-changing browser requests are JSON/fetch with same-origin validation. Thumbnails are fetched by the server with the Immich key and streamed to an authenticated browser session.
- **Auth:** `APP_PASSWORD` required; login creates a random server-side session (stored hashed). Cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` when configured. Failed-login throttling by client address. Sessions are invalidated when the password fingerprint changes.

## Stack and baseline

- **Tech stack:** Node.js 24.x, SQLite via `node:sqlite`, vanilla HTML/CSS/JS, Docker, Unraid template XML, GitHub Actions.
- **Baseline/authority refs:** current workspace contained no application files before this work; the approved design in this conversation is the product authority. The implementation relies on the Immich v4.0.0 server source and OpenAPI contract, specifically:
  - `server/src/controllers/search.controller.ts` and `server/src/dtos/search.dto.ts` — structured `filter`, `orderBy`, `cursor`, and `nextCursor`.
  - `server/src/controllers/asset.controller.ts` — `PATCH /assets` and `PUT /assets` map to `AssetService.updateAll`.
  - `server/src/services/asset.service.ts` — `updateAll` accepts `visibility: locked`, removes assets from albums, and does not call `requireElevatedPermission` for this write.
  - `server/src/controllers/asset-media.controller.ts` — thumbnail access uses `asset.view`.
- **Compatibility boundary:** Immich v4.x only. The v4 structured search shape and cursor are required; older Immich versions are rejected by a startup/connection check with a clear message. Model compatibility is limited to vision-capable `/chat/completions` endpoints that accept standard base64 `image_url` parts. No cloud provider is required.
- **Non-goals:** videos, automatic locking, unlocking, editing/deleting Immich assets, albums/shares as a review surface, multi-user accounts, mobile apps, bundled LLM/model runtime, and direct filesystem/database access to Immich.
- **Retirement/rollback:** the app only adds a new container and writes only to its own `/config`. Rollback is stopping/removing the container. Assets already locked by an approved action are intentionally not unlocked automatically.

## TDD route and change necessity

- **TDD Route:** off (per session mode). Decision: **skipped** as a strict RED/GREEN requirement; tests are still written and run alongside or before each behavior slice where practical. Authority: session Aegis bootstrap says TDD mode is off. Verification remains required before completion.
- **Change Necessity:** code-change. A configuration-only or existing-tool solution cannot provide the approved combined scan, private review queue, and gated lock workflow. The minimum boundary is a new standalone application in this workspace with its own persistence, adapters, web UI, tests, and deployment assets; no existing project code exists to modify.
- **Plan pressure check:** the design uses one canonical owner per concern (app server, worker, SQLite store, Immich adapter, model adapter) and no fallback data path. The only external mutation is the explicitly approved Immich visibility update. Lock state is persisted before the request and reconciled to `locked` only after a 2xx response.

## Data model

- `assets`: `immich_id` (PK), `filename`, `created_at`, `analysis_status` (`pending|analyzing|safe|flagged|uncertain|error`), `verdict`, `confidence`, `categories_json`, `reason`, `model`, `prompt_version`, `analyzed_at`, `analysis_attempts`, `last_error`, `review_status` (`pending|kept|lock_queued|locked|lock_failed`), `lock_requested_at`, `locked_at`, `lock_error`, timestamps.
- `scan_runs`: id, state (`queued|running|paused|completed|failed|cancelled`), phase (`enumerate|analyze|done`), cursor, discovered/analyzed/flagged/uncertain/errors counts, force flag, error, timestamps.
- `sessions`: hashed token, expiry, password fingerprint, created/last-seen timestamps.
- Invariants: a locked asset is never reanalyzed or returned to pending; `lock_queued` is persisted before the Immich write; only `flagged` or `uncertain` assets can be queued for lock or kept; errors never become safe; only one scan run may be active.

## Implementation tasks

### 1. Project skeleton, configuration, and storage

**Files:** `package.json`, `.gitignore`, `src/config.js`, `src/db.js`, `src/constants.js`, `src/util.js`, `test/config.test.js`, `test/db.test.js`.

- Create an ESM Node 24 project with `node --test` scripts and no runtime dependencies.
- Implement env parsing and validation for `APP_PASSWORD`, `IMMICH_URL`, `IMMICH_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, optional `OPENAI_API_KEY`, `PORT`, `HOST`, `DATA_DIR`, `COOKIE_SECURE`, `TRUST_PROXY`, timeouts, `PUID`/`PGID`, and `TZ`. Normalize URLs and reject missing required values with clear errors. Keep secrets out of logs and out of the browser.
- Implement SQLite schema initialization, migrations via `PRAGMA user_version`, WAL, constraints, and small query helpers with prepared statements. Persist under `DATA_DIR/vaultsweep.db`; default `/config` in the container and a local data dir for development.
- **Verify:** unit tests for config normalization, required vars, invalid values, DB schema creation, idempotent initialization, and key state constraints.

### 2. Immich and model adapters

**Files:** `src/immich.js`, `src/model.js`, `src/prompt.js`, `test/immich.test.js`, `test/model.test.js`.

- Immich adapter: connection/version and permission diagnostics (`asset.read`, `asset.view`, `asset.update`, `user.read`); cursor-paginated v4 search with `filter: { type: { eq: "IMAGE" }, visibility: { notIn: ["locked", "hidden"] } }`; owner scoping via `GET /api/users/me`; reasonable ordering; robust handling of `nextCursor`; preview fetch returning bytes and content type; `PATCH /api/assets` with the minimal body; clear structured errors (auth, permission, model unavailable, rate-limited, network, malformed response).
- Model prompt: explicit policy for visible sexual content, `safe|uncertain|nsfw`, calibration guidance, privacy (do not identify people), and strict JSON schema `{ verdict, confidence, categories, reason }`.
- Model adapter: request with system prompt + image data URL, optional bearer key, timeouts, limited retry policy, parse content that may be wrapped in markdown fences, validate enums/confidence/category/reason lengths; throw a classified error on invalid output. Record prompt version and model id.
- **Verify:** fake HTTP servers assert exact request paths/bodies/headers, cursor paging, filter values, binary media handling, model JSON parsing, fenced JSON, malformed/error/timeout cases, and that no API key is leaked in errors.

### 3. Scan worker, review transitions, and recovery

**Files:** `src/store.js` (or methods in `db.js`), `src/worker.js`, `src/reconcile.js`, `test/worker.test.js`.

- Implement scan creation: one active run; incremental mode queues unseen images only; force rescan re-queues non-locked assets with stale/new model/prompt; pause/resume/cancel.
- Implement enumeration loop that upserts asset metadata transactionally and moves to analysis when the cursor is exhausted. Skip locked/hidden and non-images based on filter; tolerate empty pages and cursor loops.
- Implement analysis loop: claim one `pending` asset, set `analyzing`, fetch preview, classify, validate, set verdict (`safe|flagged|uncertain|error`), increment counters, with bounded automatic retries and persisted attempt counts. Never mark safe on failure.
- Implement review transitions: `flag/uncertain -> kept`; `flag/uncertain/lock_failed -> lock_queued`; `lock_failed -> pending` only when explicitly dismissed; never approve locked/kept/safe. Queueing is idempotent per asset.
- Implement lock processing: select `lock_queued`, call Immich PATCH, mark `locked` and timestamp on 2xx, otherwise `lock_failed` with actionable error. Persist intent before the call; support retry and avoid duplicate concurrent requests.
- Recovery on startup: mark in-flight `analyzing` as error/retryable, resume eligible running/paused runs safely, reset stale `lock_queued` items for idempotent retry, and keep finalized states. Worker loop must not spin on errors.
- **Verify:** tests with fake adapters for happy path, flagged + uncertain, incremental second scan, force rescan, pause/resume, restart recovery, error not-safe, invalid JSON, lock success, lock failure/retry, idempotent duplicate approvals, and no Immich write before approval.

### 4. Web application and review experience

**Files:** `src/server.js`, `src/auth.js`, `src/http-utils.js`, `src/pages.js`, `src/static/*`, `test/server.test.js`, `test/auth.test.js`.

- Implement routing and request parsing with built-in HTTP server, JSON body limits, static assets, secure response headers, request IDs, graceful shutdown.
- Auth routes: login page/form, session cookie, logout, throttled failures, unauthenticated redirect/401 behavior. Protect all app and thumbnail endpoints.
- App APIs/pages: dashboard status and scan controls; queue listing/filtering/pagination; thumbnail proxy; per-asset keep/lock actions; bulk lock/keep with explicit confirmation; retry/requeue where allowed; history/activity; connection diagnostics; config status showing missing/invalid env var names without secret values.
- UI: clear “Review queue”, “Locked”, “Kept”, and “Needs attention” states; blurred thumbnails by default with reveal toggle; high-confidence-first ordering; visible verdict/confidence/reason; responsive layout; semantic buttons, labels, focus states, keyboard operation; confirm dialog for lock explaining Immich Locked behavior; empty/loading/error states; no optimistic mark-as-locked before server success; disabled controls while actions run.
- **Verify:** HTTP tests for auth enforcement, cookie flags/password invalidation, CSRF/origin checks, validation, page rendering/escaping, thumbnail authorization and streaming, scan/review API transitions, and headers. UI smoke check against a running local server with seeded test data and representative long text/missing thumbnails.

### 5. End-to-end harness and operational tests

**Files:** `test/e2e.test.js`, `test/fixtures/*`.

- Start fake Immich and fake OpenAI-compatible servers, the real app server/worker on ephemeral ports, and drive the full lifecycle through HTTP: login → configure status → scan pages → queue → keep one → bulk lock approved → history → restart app with same data dir → incremental scan.
- Assert at the fake Immich boundary that only approved asset IDs were sent `visibility: locked`, that lock failure is visible/retryable, and that no API/model call happens before scan start.
- Add a fake-server concurrency check to ensure lock requests are not duplicated.
- **Verify:** `node --test` passes end to end; manually start the app locally and fetch `/healthz`, login page, and queue HTML with seeded fake data.

### 6. Container and Unraid packaging

**Files:** `Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, `docker-compose.yml`, `unraid/vaultsweep.xml`, `.env.example`, `.github/workflows/publish-image.yml`.

- Dockerfile: `node:24-bookworm-slim`, non-root runtime via PUID/PGID (default `1000:1000`; template uses `99:100`), writable `/config`, healthcheck using Node, expose `8080` (or configurable `PORT`), no npm install, `NODE_ENV=production`.
- Entrypoint: if root, validate/chown `/config`, drop to configured UID/GID with `setpriv`/`gosu`; exec `node src/server.js`. Ensure it works when already non-root.
- Compose: build/image placeholder is avoided by using `image: vaultsweep:local` plus `build: .`, mapped port, volume, env file, restart policy.
- Unraid XML: `ghcr.io/OWNER/vaultsweep:latest` placeholder must be documented clearly; volume `/mnt/user/appdata/vaultsweep:/config`, WebUI port, required Immich/OpenAI/password fields, PUID/PGID, optional `COOKIE_SECURE`. Do not embed secrets.
- Workflow: build and push multi-arch image to GHCR on tags/main, using `GITHUB_TOKEN` packages permission and repo/owner metadata.
- **Verify:** syntax-check shell and XML, inspect compose config if Docker is unavailable, parse workflow YAML, and run a container-build dry check only if a Docker/Podman binary is available. Report honestly if container runtime is unavailable in this environment.

### 7. Documentation and final review

**Files:** `README.md`, `docs/operations.md` (only if needed), update this plan only for material deviations.

- Document quick start, required variables, creating the least-privilege Immich API key, local model configuration and test prompt, Unraid install/import, GHCR publishing, reverse proxy/HTTPS, backups of `/config`, what gets sent to the model, locked-folder effects and rollback limits, troubleshooting and verification commands.
- Review final diff for scope, secrets, unsanitized HTML, missing error handling, and consistency with design. Run full test suite and any runnable static checks.
- State explicit verification gaps: no live Unraid/Immich/model endpoint, no published container image, and classifier accuracy depends on the user’s model. Do not claim those are verified.

## Verification summary

- `node --test` — unit, HTTP/auth, worker, and end-to-end tests.
- `node --check` on every `.js` file; shell syntax check on `docker-entrypoint.sh`; XML parse on Unraid template; YAML parse on compose/workflow if available.
- Local app smoke run with ephemeral config and fake upstreams; authenticated page and API checks.
- Docker image build/run only if a container runtime is available; otherwise document as unverified.

## Risks and recovery

- **Misclassification:** mitigated by manual-only lock and an explicit `uncertain` verdict; model/prompt are recorded so results can be invalidated on change.
- **Unknown lock outcome after timeout:** lock intent is idempotent; requeue is safe, and the UI shows failure until a later 2xx. Never claim success from an unconfirmed write.
- **Large libraries:** cursor pagination and sequential work avoid unbounded memory; SQLite persists progress. Stats and queue queries need indexes.
- **Secrets exposure:** environment-only secrets; server-side proxy for thumbnails; no-store headers; logs sanitize auth headers. Document that a public deployment needs HTTPS and strong password.
- **PUID/PGID edge cases:** entrypoint falls back only when not running as root (documented). If chown fails, fail fast with a clear message rather than running with a broken config directory.
