# Aki Discord Control — Render recovery notes

These notes are based on a read-only review of the public `main` branch. They do not represent a deploy or a confirmed diagnosis of the current Render service.

## What the repository currently shows

- `render.yaml` uses `npm ci --no-audit --no-fund`, `npm start`, and health check path `/health`.
- `server.js` defines `/health` and binds the listener using `process.env.PORT` on `0.0.0.0`.
- Startup then awaits `initDb()`, restores sessions, and persists sessions. The final startup catch logs a sanitized error code and exits with status 1. Therefore a PostgreSQL connection, SSL, or migration error can take the process down after the HTTP listener has opened.
- `package.json` declares Node `>=22.12.0` without an upper bound. The package lock's root metadata declares `>=22.12.0 <23.0.0`. Render's current default Node release is 24.x for services created on/after 2026-10-21, so pinning Node 22 makes runtime selection deterministic and consistent with the lockfile.
- `render.yaml` currently declares a Starter web service and a Basic PostgreSQL plan. Confirm the actual Render service and database state/billing before applying Blueprint changes; do not provision or upgrade paid resources blindly.

## Small Node-version consistency hotfix

Apply `aki-node-version-hotfix.patch` to:
- bound the `engines.node` range to `<23.0.0`, matching the lockfile metadata;
- add `.node-version` with `22.22.0`.

This is a reproducibility fix, not proof that Node version caused the failure.

## Confirm the actual failure before changing database settings

1. Render Dashboard → service `aki-discord-control` → Deploys → select the newest failed deploy.
2. Determine whether it says **Build failed** or **Deploy failed**.
3. If Build failed, capture the first error in Build Logs (especially npm/engine/lockfile errors).
4. If Deploy failed, capture Runtime Logs from process start through `Application startup failed` / `Database ...` lines.
5. Check the linked PostgreSQL resource is available and the service's `DATABASE_URL` is populated from the intended database. Do not paste the URL; it contains credentials.
6. Do not rotate OAuth secrets or bot tokens just to troubleshoot a database failure.

## Do not change blindly

- Do not change the health check path: `/health` already exists in the checked source.
- Do not change the port binding: the checked source already uses `PORT` and `0.0.0.0`.
- Do not delete PostgreSQL, migrations, or existing data.
- Do not redeploy a Blueprint if it would create/upgrade paid resources without reviewing the plan first.

After the first failing log line is identified, fix that specific issue, deploy once, and verify `/health` plus `/api/health`.
