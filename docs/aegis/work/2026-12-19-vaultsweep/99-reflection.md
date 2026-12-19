# Build VaultSweep for Immich v4 and Unraid - Reflection

Goal status: **done** for the build-and-verify scope. External deployment and live-service validation remain **needs-verification**.

## What was delivered

VaultSweep is a zero-runtime-dependency Node.js 24 app with a password-protected review UI, sequential scan worker, SQLite persistence, Immich v4 and OpenAI-compatible adapters, retry/recovery states, and gated Locked moves. Packaging includes Docker, Compose, an Unraid template with owner placeholders, an environment example, and a GHCR publishing workflow.

## Verification basis

- 46 tests pass with `node --test --test-isolation=none`, including a fake Immich + fake OpenAI end-to-end flow: scan → review → Keep → approved Locked moves → restart → incremental scan → failed move → retry.
- Headless Edge UI smoke passes: default blur, reveal transition, selection/bulk enablement, confirmation dialog, Keep reload, diagnostics, and 390 px mobile reflow. Seven screenshots are under `docs/screenshots/`.
- Unraid XML parsed (13 Config entries), Compose and workflow YAML parsed, `docker-entrypoint.sh` passed `bash -n`, and README local links were checked.

## Boundary and residual risk

- At implementation closeout no Docker/Podman runtime existed here, so the image was not built or run in this workspace. Later on 2026-12-19 the repository was pushed to `baraboo5/vaultsweep`; GitHub Actions run 50551185182 passed the test suite and published the public multi-architecture image. An anonymous GHCR manifest check returned the OCI index for `linux/amd64` and `linux/arm64`. The container has still not been run here.
- No live Immich v4, local vision model, or Unraid host was available. The Immich adapter was written against the v4.0.0 server source/OpenAPI contract and mock-tested.
- The Unraid template now points at `ghcr.io/baraboo5/vaultsweep:latest`; the earlier owner placeholder was replaced after publishing.
- Model accuracy is inherently variable; the design compensates with manual approval and an explicit `uncertain` verdict but cannot guarantee detection.

## Change and compatibility notes

- Immich v4 search includes partner-owned timeline assets by default. The adapter calls `/api/users/me` and keeps only the API key owner's assets, adding `user.read` to the least-privilege key.
- ADR backfill skipped: the architecture and alternatives are recorded in the approved plan and README; the decision is documented and not expensive to reverse pre-release, so the separate ADR creation gate was not met. No separate baseline file exists beyond the plan/README for this greenfield project.

## Next external steps

1. Import the updated Unraid template and supply the app password, Immich API key, and model endpoint.
2. Install with a small trial library, press **Setup → Test connections**, scan a small batch, approve one image, and verify it appears in Immich's PIN-protected Locked Folder.

Method Pack output does not grant completion authority.
