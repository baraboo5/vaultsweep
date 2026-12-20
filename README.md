# VaultSweep

**A private NSFW review queue for Immich, screened by your local vision model.**

VaultSweep scans the images and videos in your Immich v4 library, sends only Immich previews and sampled video frames to an OpenAI-compatible vision endpoint you control, and gathers flagged and uncertain results in one password-protected review screen. **Nothing in Immich changes until you approve a move.** Approved media is moved into Immich's PIN-protected Locked Folder through Immich's own API.

![VaultSweep review queue with thumbnails blurred by default](docs/screenshots/queue-blurred.png)

> The screenshots use seeded demo data with illustrated placeholders. They do not contain images from a real library.

## What it does

1. **Scans** images and videos in your Immich timeline and archive. Locked, hidden, trashed, offline, partner-owned, and non-image/video assets are skipped.
2. **Classifies** each new image by sending an Immich preview to your local OpenAI-compatible vision model. Videos are downloaded temporarily, sampled into evenly spaced frames with `ffmpeg`, and each frame is classified. The model returns strict JSON: `safe`, `uncertain`, or `nsfw`, plus confidence, categories, and a short reason.
3. **Collects** `flagged` and `uncertain` results in the review queue, highest-risk first. Thumbnails are blurred until you press **Reveal thumbnails**.
4. **Waits for you.** **Keep** writes nothing to Immich. **Move to Locked** asks for confirmation first.
5. **Moves only approved media** by calling `PATCH /api/assets` with `visibility: "locked"`. Immich removes the item from the timeline, albums, and shared links and protects it with your Immich PIN.

VaultSweep does not delete media, unlock assets, edit Immich's database or media files, or lock anything automatically. It never stores permanent copies of your media: only asset IDs, filenames, media type, dates, classification results, and action history live in its SQLite database. A video is downloaded to the container's private temp directory for frame sampling and deleted when its analysis finishes.

### 0.2.0 detection update

- **Videos are now in scope.** The scanner searches for images and videos, samples up to `VIDEO_FRAME_COUNT` frames per video (default 6), and classifies each frame. A flagged frame makes the video flagged; any uncertain frame makes it uncertain; only all-safe frames make it safe.
- **The classifier definition is broader.** It now explicitly screens for fetish/kink attire (latex, rubber, PVC, leather, harnesses, bondage gear, collars, cuffs, gags, hoods, masks), sex toys and BDSM equipment, and sexualized scenes where genitals, buttocks, breasts, or faces are covered or masked. Visible nudity is no longer required.
- **Contradictory model output is routed to review.** A model result that says `safe` but names any category other than `none` is stored as `uncertain`.
- **Existing results need one re-scan.** The prompt version changed to `nsfw-screen-v2`, so the next **Start scan** re-analyzes unreviewed items from the previous prompt and adds videos. Kept and locked items remain untouched.

## Requirements

- **Immich v4.x** (the adapter targets the v4.0 API contract; v3 and older are rejected with a clear message).
- An **Immich API key** for the user whose library you want to review, with these permissions only:
  - `asset.read` — search and read asset metadata
  - `asset.view` — fetch previews and video playback for the model and review queue
  - `asset.update` — set approved assets to `visibility: locked`
  - `user.read` — read your user ID so partner-owned assets are not analyzed or eligible for Locked
- A **vision-capable local model** exposed through an OpenAI-compatible `/chat/completions` endpoint that accepts base64 `image_url` data URLs. This project does not bundle a model or GPU runtime.
- Docker (or a Unraid host with the Docker service).
- **`ffmpeg` and `ffprobe`** for video sampling. They are included in the Docker image; source runs need them on `PATH` (or set `FFMPEG_PATH` / `FFPROBE_PATH`).
- Network access from the container to both Immich and the model endpoint. Use their LAN addresses; `localhost` inside the container means the container itself.

## Quick start with Docker Compose

```bash
cp .env.example .env
# Edit .env: set APP_PASSWORD, IMMICH_URL, IMMICH_API_KEY,
# OPENAI_BASE_URL, OPENAI_MODEL, and optional OPENAI_API_KEY.
docker compose up -d --build
docker compose logs -f vaultsweep
```

Open `http://<docker-host>:8080`, sign in with `APP_PASSWORD`, go to **Setup**, and press **Test connections**. Then open **Overview** and press **Start scan**.

If you use a different host port, set `VAULTSWEEP_PORT` in `.env` (Compose publishes that port to port 8080 in the container).

### Create the Immich API key

In Immich, open **Account Settings → API Keys → New API Key**. Select only the four permissions listed above. Copy the key directly into `IMMICH_API_KEY` (or the Unraid template field); do not put it in a URL or commit it.

`IMMICH_URL` is the server root, for example `http://192.168.1.10:2283`. A trailing `/api` is accepted and normalized away.

### Configure the local model

`OPENAI_BASE_URL` is the base URL that exposes `/chat/completions` (for example `http://192.168.1.10:11434/v1` for an Ollama-style endpoint, or the equivalent URL from your local inference server). `OPENAI_MODEL` must be the exact model ID that server advertises and must be vision-capable. Set `OPENAI_API_KEY` only if the endpoint requires a bearer token.

The **Setup → Test connections** button verifies that Immich answers as v4, your API key has the required permissions, your user ID is readable, and the model endpoint answers a tiny text-only prompt. It does not send media.

## Unraid installation

The container image is published at [`ghcr.io/baraboo5/vaultsweep:latest`](https://github.com/baraboo5/vaultsweep/pkgs/container/vaultsweep) for `linux/amd64` and `linux/arm64`. There is no Community Applications listing yet, so import the template manually:

1. Copy [`unraid/vaultsweep.xml`](unraid/vaultsweep.xml) to the Unraid flash drive at `/boot/config/plugins/dockerMan/templates-user/my-VaultSweep.xml`.
2. In Unraid, go to **Docker → Add Container**, choose the **VaultSweep** template, fill in the fields, and click **Apply**.

The template and the [`Test and publish container image`](.github/workflows/publish-image.yml) workflow are already set up for the [`baraboo5/vaultsweep`](https://github.com/baraboo5/vaultsweep) repository. If you fork it under another owner or repository name, update the image and GitHub URLs in the template and let your fork's workflow publish its own image. To pull the public image directly without the template:

```bash
docker pull ghcr.io/baraboo5/vaultsweep:latest
```

The template defaults to:

- WebUI port **8080**
- Appdata path **`/mnt/user/appdata/vaultsweep` → `/config`**
- Owner **PUID 99 / PGID 100**

Required fields: app password, Immich URL and API key, local model base URL, and model name. Optional: model API key, timezone, `COOKIE_SECURE`, `TRUST_PROXY`, video sample frames, and the video download limit.

> `localhost` inside the container is not the Unraid host. Use the Unraid host's LAN IP (or a Docker network where both container names resolve) for `IMMICH_URL` and `OPENAI_BASE_URL`.

### Alternative — build locally on Unraid

Copy this repository to the Unraid host, then run:

```bash
cd /path/to/vaultsweep
docker build -t vaultsweep:local .
```

Edit [`unraid/vaultsweep.xml`](unraid/vaultsweep.xml) so `<Repository>` is `vaultsweep:local` (and optional support/project URLs point somewhere useful), copy it to `/boot/config/plugins/dockerMan/templates-user/my-VaultSweep.xml`, and import it as above. A Compose Manager stack can instead use [`docker-compose.yml`](docker-compose.yml) with a filled-in `.env`.

## Reviewing and locking

- **Review queue:** shows `Flagged` and `Uncertain` items. Filter by verdict, reveal/hide thumbnails, select individual items, keep items, or move selected items to Locked.
- **Confirmation:** every Locked move opens a confirmation dialog explaining that Immich removes the item from the timeline, albums, and shared links and requires your PIN to view.
- **Queue is not the library:** queueing a lock removes the item from the review queue immediately; the app then calls Immich. A 2xx response marks it **Locked**. If Immich rejects or cannot confirm the move, it appears under **Needs attention** with **Retry move** and **Keep in library** actions.
- **Keep** is reversible within VaultSweep: go to **Activity → Kept → Return to review** to put the item back in the queue.
- **Locked is one-way here:** VaultSweep can move media to Locked only after approval; it has no unlock action. If you need an asset back, use Immich's own UI.
- **Activity** records locked, kept, failed move, and failed analysis items. Locked media previews are not served by this app; Immich protects the files with your PIN.

### Scan behavior

- **Start scan** is incremental: new images and videos are analyzed, existing completed results are reused, and kept/locked decisions are preserved.
- **Rescan all** re-analyzes items that are still awaiting review (including prior errors and flagged/uncertain items). Kept and locked items are untouched.
- If the configured model name or prompt version changes, the next scan re-analyzes unreviewed items so results reflect the current classifier. Kept and locked items remain untouched.
- Analysis is sequential (one asset at a time; a video's sampled frames are classified one at a time) to avoid flooding a local GPU. Pause, resume, and cancel are available. Queued, running, and paused state is persisted; queued/running scans resume after a container restart, while paused scans wait for you to press Resume.
- Network, timeout, rate-limit, and server failures are retried up to `MAX_ANALYSIS_ATTEMPTS` with backoff. Validation failures, authentication failures, and exhausted retries appear as **Analysis error** in Activity; an error is never treated as `safe`.
- Cancelling stops the scan; items not yet analyzed remain pending until a later scan. Failed Locked moves are never retried automatically — use **Retry move**.
- The queue lists flagged and uncertain results only. A model `safe` result with confidence below `0.6` is converted to `uncertain`, and a `safe` result that names a non-`none` category is also treated as `uncertain`, so both reach human review.

## Configuration reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_PASSWORD` | required | Password for the single review-screen login. Minimum 8 characters. |
| `IMMICH_URL` | required | Immich v4 root URL. Without `/api` is preferred; a trailing `/api` is normalized. |
| `IMMICH_API_KEY` | required | Immich API key with `asset.read`, `asset.view`, `asset.update`, `user.read`. |
| `OPENAI_BASE_URL` | required | Local OpenAI-compatible base URL; usually ends in `/v1`. |
| `OPENAI_MODEL` | required | Vision-capable model ID served by that endpoint. |
| `OPENAI_API_KEY` | empty | Optional bearer token for the model endpoint. |
| `DATA_DIR` | `/config` in container | SQLite data directory. The container maps `/config` to appdata. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Container listen address. |
| `PUID` / `PGID` | `1000` / `1000` in the image; `99` / `100` in the Unraid template | Ownership of `/config` after the container starts as root. |
| `TZ` | `UTC` | Passed through for timestamps/logging. DB timestamps are stored in UTC. |
| `COOKIE_SECURE` | `false` | Set `true` only when VaultSweep is served over HTTPS. |
| `TRUST_PROXY` | `false` | Set `true` only behind a trusted reverse proxy sending `X-Forwarded-For/Host/Proto`. |
| `VAULTSWEEP_PORT` | `8080` | Compose-only host port mapped to container port 8080. |
| `MODEL_TIMEOUT_MS` | `180000` | Per-request model timeout. |
| `IMMICH_TIMEOUT_MS` | `30000` | Per-request Immich timeout. |
| `MODEL_MAX_TOKENS` | `300` | `max_tokens` sent for classification responses. |
| `MAX_ANALYSIS_ATTEMPTS` | `2` | Attempts per asset for retryable model/network failures. |
| `VIDEO_FRAME_COUNT` | `6` | Evenly spaced frames sampled per video (1–12). More frames improve recall but add model calls. |
| `VIDEO_FRAME_WIDTH` | `1280` | Width of each sampled video frame sent to the model, in pixels. |
| `VIDEO_MAX_MB` | `512` | Videos larger than this download limit are reported as analysis errors instead of sampled. |
| `VIDEO_DOWNLOAD_TIMEOUT_MS` | `300000` | Timeout for downloading a video from Immich for frame sampling. |
| `VIDEO_FRAME_TIMEOUT_MS` | `30000` | Per-command timeout for `ffprobe` and each `ffmpeg` frame extraction. |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Override binaries for source runs; the Docker image includes both. |
| `RETRY_BASE_MS` | `2000` | Base backoff for retryable analysis failures. |
| `WORKER_POLL_MS` | `1000` | Worker idle polling interval (minimum 50 ms). |
| `SESSION_TTL_HOURS` | `168` | Login session lifetime. |

Configuration is read from environment variables at container start. The Setup page shows the effective non-secret values and whether secrets are configured; it never displays secret values.

## Security and privacy

- **Secrets stay server-side.** `IMMICH_API_KEY`, `OPENAI_API_KEY`, and `APP_PASSWORD` are never sent to the browser. Browser requests to Immich and the model go through the app server.
- **Login:** a single app password, server-side sessions with random 256-bit tokens stored only as SHA-256 hashes, `HttpOnly` + `SameSite=Lax` cookies, login throttling (8 failures per 10 minutes per client address), and session expiry. Changing `APP_PASSWORD` invalidates existing sessions when the container restarts.
- **Request protection:** state-changing API requests require a same-origin custom header and a matching `Origin`/`Referer` host. The server sends no CORS permissions. HTML/API/thumbnail responses are `no-store`; the app sends a restrictive Content Security Policy, `X-Frame-Options: DENY`, `nosniff`, and related headers. Optional HSTS is sent when `COOKIE_SECURE=true`.
- **Keep it private.** The review screen can reveal sensitive media. Run it only on a trusted LAN/VPN, or publish it behind HTTPS with a strong password. If you use a reverse proxy, set `COOKIE_SECURE=true`; set `TRUST_PROXY=true` only when the proxy is trusted and strips/sets forwarded headers itself.
- **What goes to the model:** one Immich preview per photo, or up to `VIDEO_FRAME_COUNT` sampled JPEG frames per video, base64-encoded with the screening prompt. Check whether your local model server logs prompts or images; VaultSweep does not control that server. Configuring a cloud endpoint would send previews and video frames outside your network.
- **What is stored:** `/config/vaultsweep.db` contains Immich asset IDs, filenames, media type, dates, verdicts, confidence, categories, short reasons, review statuses, and timestamps. It contains no media copies. Treat `/config` backups as sensitive.
- **Temporary video file:** for a video, VaultSweep downloads the Immich playback stream to an OS temp directory (not `/config`), extracts frames, then deletes the temp directory in a `finally` block on success or failure. It does not persist the clip.
- **Immich key scope:** VaultSweep uses only `POST /api/search/metadata`, `GET /api/users/me`, `GET /api/api-keys/me`, `GET /api/server/version`, `GET /api/assets/{id}/thumbnail?size=preview`, `GET /api/assets/{id}/video/playback`, and `PATCH /api/assets` with `{ids, visibility: "locked"}`. It never requests delete, album, or sharing permissions.

## Detection limits

The classifier is your local vision model, not a guarantee. Accuracy varies by model, quantisation, prompt handling, image type, and the endpoint's OpenAI compatibility. VaultSweep includes `uncertain` results for human review, treats low-confidence `safe` outputs as uncertain, and treats a `safe` verdict that names a category as uncertain—but false negatives and false positives are still possible. Review before locking, and keep ordinary backups of anything important.

Images are screened from Immich's `preview` rendition, not the original file. Videos are sampled at evenly spaced points (5%–95% of duration by default) after downloading the Immich playback stream. Content that appears only between sample points, or is too small to resolve at the sampled resolution, can still be missed. Videos can also fail when larger than `VIDEO_MAX_MB`, when transcoding/playback is unavailable in Immich, or when `ffmpeg` cannot decode the file; those appear as analysis errors, never as safe. No audio is transcribed. Hidden, locked, trashed, offline, partner-owned, and non-image/video assets are skipped by the search filter and the adapter's owner check.

The classifier prompt is versioned: `nsfw-screen-v2` covers explicit nudity, sex acts, fetish/kink attire, BDSM gear, sex toys, and covered or masked sexualized scenes. That improves the odds of catching the categories in that definition, but it cannot guarantee them on every local model or quantization. If your hardware allows, a stronger vision-language model (or more video frames via `VIDEO_FRAME_COUNT`) is the next lever for recall.

## Operations and troubleshooting

### Health and logs

```bash
curl -fsS http://localhost:8080/healthz
docker compose logs --tail=100 vaultsweep
```

`/healthz` reports liveness and database access only. Use **Setup → Test connections** for upstream checks.

### Common errors

- **Immich rejected the API key / 401:** re-copy the key; make sure the key belongs to the same user whose library you are reviewing.
- **Immich denied permission:** the key needs `asset.read`, `asset.view`, `asset.update`, and `user.read`. Recreate it with those permissions.
- **Immich v4.x is required:** this build targets the Immich v4 API. Upgrade Immich before continuing.
- **Preview unavailable from Immich:** the asset may have been removed or its preview may be unavailable; check Immich and retry from Activity if an analysis errored.
- **Video analysis needs ffmpeg:** use the current VaultSweep image (which bundles `ffmpeg`), or install `ffmpeg`/`ffprobe` on `PATH` for a source run.
- **Video is larger than the analysis limit:** raise `VIDEO_MAX_MB` if you want large clips sampled, or leave it; the video appears as an analysis error rather than safe.
- **ffmpeg or ffprobe timed out:** raise `VIDEO_FRAME_TIMEOUT_MS` (per command) or `VIDEO_DOWNLOAD_TIMEOUT_MS` for large files or slow storage.
- **Immich video playback failed:** confirm the key has `asset.view` and the video's playback/transcode is available in Immich. Playback errors are never treated as safe.
- **Model timed out or returned invalid JSON:** increase `MODEL_TIMEOUT_MS` and/or `MODEL_MAX_TOKENS`, confirm the model is vision-capable, and use a model that follows JSON-only instructions. Failed items appear under **Activity → Needs attention**.
- **Model rejected the API key / 404 model not found:** confirm `OPENAI_BASE_URL` includes the endpoint prefix (commonly `/v1`), the model ID matches, and the optional key is correct.
- **Can sign in, then immediately get signed out:** if you serve over HTTPS, set `COOKIE_SECURE=true`; over plain HTTP leave it `false`. If using a reverse proxy, ensure `Host`/`Origin` are preserved or configure `TRUST_PROXY=true` only with a trusted proxy.
- **Can't reach Immich/model from the container:** do not use `localhost`; use the Unraid host's LAN IP or a shared Docker network. Check host firewall rules.
- **A move failed after clicking Move to Locked:** open Activity → Needs attention, then **Retry move** or **Keep in library**. VaultSweep never marks an unconfirmed move as complete.

### Backup, restart, rollback

- Stop the container before copying `/config`, or back up the whole directory including `vaultsweep.db*` files. It is small and contains no media files.
- A restart resumes queued/running scans, keeps paused scans paused, retries interrupted analysis, and attempts queued Locked moves again (the Immich update is idempotent).
- Rollback is stopping/removing the container and its appdata. **Assets already moved to Locked stay in Immich Locked**; unlock them through Immich if needed. VaultSweep cannot undo that.

## Development and verification

Requirements: **Node.js 24+** (built-in `node:sqlite`, `fetch`, and `WebSocket`). There are no runtime npm dependencies and no build step.

```bash
node --test --test-isolation=none     # all unit, HTTP/auth, worker, and fake-service E2E tests
node --test --test-isolation=none test/e2e.test.js
node scripts/ui-smoke.js            # optional; requires Edge/Chrome, or set BROWSER_PATH
```

Useful direct development run:

```bash
node src/server.js
```

For the UI smoke test, set `BROWSER_PATH` if Edge/Chrome is not in a standard location. The script starts a local-only server with seeded demo data, submits the password login form in a headless browser, then clicks through blur/reveal, selection, the lock dialog, Keep, diagnostics, and a 390 px mobile viewport, and writes updated screenshots to `docs/screenshots/`. Linux CI without a browser should skip it. The GitHub workflow runs the unit/E2E suite on Node 24 before publishing the image.

### Project layout

| Path | Purpose |
| --- | --- |
| `src/server.js`, `src/http-utils.js`, `src/auth.js` | Web server, routing, sessions, same-origin checks |
| `src/pages.js`, `src/static/` | Server-rendered pages, CSS, progressive enhancement JS, icon |
| `src/store.js`, `src/db.js` | SQLite schema, scan/review state transitions, recovery queries |
| `src/worker.js` | Sequential scan/classification worker and prioritized lock queue |
| `src/immich.js`, `src/model.js`, `src/prompt.js`, `src/video.js` | Immich/model adapters, video frame sampling, classification prompt/parser |
| `test/` | Unit, auth/HTTP, worker, and mock-service end-to-end tests |
| `scripts/ui-smoke.js` | Optional headless-browser UI smoke test and screenshot capture |
| `Dockerfile`, `docker-entrypoint.sh`, `docker-compose.yml` | Container runtime |
| `unraid/vaultsweep.xml` | Unraid Docker template pointed at the published GHCR image |
| `.github/workflows/publish-image.yml` | Tests then builds/pushes multi-arch image to GHCR on `main` and version tags |

### Verified here vs. still environment-dependent

This build has been exercised locally with the full unit/HTTP/worker suite, a mock Immich + mock OpenAI end-to-end workflow (including restart, incremental scan, and a failed Locked move retry), and a real headless Chromium/Edge UI smoke test. The Immich calls were written against the v4.0.0 server source/OpenAPI contract.

The 0.2.0 changes pass 55 VaultSweep tests. New coverage includes frame sampling, command invocation, download limits, SQLite v1→v2 migration, frame aggregation, and the full worker flow with a fake video service/model. The real `ffmpeg`/`ffprobe` path was also exercised against a generated 3-second test clip, producing three valid JPEG frames at the expected sample timestamps. Those binaries are installed by the Dockerfile and are not bundled with the Node source.

The GitHub Actions workflow runs the tests and builds/pushes multi-architecture images on push; earlier VaultSweep releases were verified in GHCR. Not verified in this workspace for 0.2.0: running the container, installing on a live Unraid host, calling a real Immich server or real vision model, or measuring recall on a real NSFW library. Start with a small test library and confirm the review and Locked flow after re-scanning.

## Screenshots

| Queue (blurred by default) | Queue (revealed) |
| --- | --- |
| ![Review queue with blurred thumbnails](docs/screenshots/queue-blurred.png) | ![Review queue with revealed abstract demo images](docs/screenshots/queue-revealed.png) |

| Lock confirmation | Activity and recovery |
| --- | --- |
| ![Move to Immich Locked confirmation dialog](docs/screenshots/lock-dialog.png) | ![Activity page with kept, locked, failed move, and analysis error rows](docs/screenshots/activity.png) |

![Overview with scan status and review counts](docs/screenshots/overview.png)

![Setup page with connection diagnostics](docs/screenshots/setup.png)

## License

`package.json` marks this project `UNLICENSED`; there is no license file. Add one before redistributing or accepting third-party contributions.
