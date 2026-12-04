# Bot2 Setup Guide

Before starting the app, prepare the target machine first.

## Requirements

1. Install Node.js **22.15 or newer** (Docker uses Node 24).
2. Install Camoufox and its system libraries as described below; Google Chrome
   and stock Firefox are not used.
3. Make sure you have internet access for dependency/browser installation.

Camoufox (Firefox-based) runs **headless-only**. A graphical desktop or display server is not
required, including on Ubuntu Server. There is no remote desktop endpoint.

The application heartbeat and Docker healthcheck use the OS temporary directory
(`node:os.tmpdir()`), including `%TEMP%` on Windows and normally `/tmp` on Linux.
The bot does not require `C:\tmp` on Windows. The selected temporary directory
must exist and be writable by the user running the bot.

## Setup

1. Open a terminal in this folder.
2. Review and update `config.toml` before running the app. Set `[app].api_url` to the full HTTP(S) URL, for example `https://api.example.com`.
3. Install dependencies:

```bash
npm install
npx camoufox fetch
```

The fetch command installs the browser paired with the locked Camoufox package
and its fingerprint data, into the current user's cache. Run it as the same user
that runs the bot. Do not use `camoufox set` to follow a different browser channel.
The browser archive is large (about 1.3 GB for the validated Linux x64 build), so
allow enough download time and disk space for the extracted browser too.

On Ubuntu/Debian, install Firefox's shared-library dependencies first. The
`Dockerfile` lists the Debian 12 packages; Ubuntu package names vary by release.
The Playwright CLI can install dependencies (`npx playwright-core install-deps firefox`),
but also installs Xvfb for its headed tooling. **The bot does not use
or require Xvfb.** Prefer the Docker image for the tested headless-only setup.
Do not install Playwright's stock Firefox binary in place of Camoufox.

4. For the source repository, build with `npm run build`. Release packages already
   contain the bundle. Start the app:

```bash
npm run start
```

## Notes

- Install Node.js using the official installer for Windows, macOS, or Linux.
- The locked runtime is `camoufox@0.5.9` with `playwright-core@1.61.1`; Camoufox
  requires Playwright below 1.63. The full `playwright` package is no longer needed.
- Keep the dependencies external to the bundle: Camoufox loads packaged data and
  native dependencies at runtime. The build script already does this.
- If you move this package to another machine or operating system, run `npm install` again on that target machine.

## Restart, standby and shutdown (Windows/Linux)

The supported entry points all use the same Node launcher:

- Source development: `npm run dev` (or `node --import tsx src/launcher.ts --watch`).
- Source checkout after build: `npm start` (or `node dist/bundle/index.js`).
- Extracted release: `npm start` (or `node bundle/index.js` from the release folder).
- Docker: the existing Node CMD starts that same bundled launcher.

Keep the **whole `bundle` directory**, including `worker/index.js`, when deploying.
Do not run `src/main.ts` or `bundle/worker/index.js` as the entry point: those are
internal workers, not supervisors. No PM2 or Docker is required for a requested restart.

The launcher owns one worker. A dashboard restart is accepted once, drains active
tasks/loops using the existing timeout policies, saves sessions and closes resources.
Only after the old worker exits cleanly does the launcher create a fresh worker.
Duplicate requests during that drain are combined. The restart ACK means **accepted**,
not that the new worker is already ready; check the new startup log and control
connection. Restart from standby starts ACTIVE, as before. In Docker, a requested
restart now replaces the worker **inside the same container**; the container ID and
container restart counter need not change.

Standby/resume stays in the same worker, keeps the control connection alive and
preserves pending tasks. Resume recreates browser resources lazily. Neither path
changes the order-discovery/chat intervals or concurrency settings.

Use Ctrl+C or a normal supervisor/container stop for graceful shutdown. On Windows,
the launcher tells the worker to drain through IPC instead of forcefully sending
SIGTERM to it. Stop takes precedence over an in-flight restart and never respawns.
Dev source changes also wait for this drain; there is no five-second forced kill.
Changes to the launcher's own implementation require restarting `npm run dev`.

If a worker crashes or startup/cleanup fails, the launcher exits nonzero rather
than retrying forever. Without an external supervisor, inspect the error and start
it again manually. Docker's existing restart policy and PM2 autorestart remain
external crash recovery. `ecosystem.config.cjs` uses a shutdown message and a
12-minute grace period; allow sufficient grace in any other supervisor too.
Its memory limit monitors the launcher, not aggregate worker/browser memory;
Docker resource limits remain unchanged. Never run multiple launchers against the
same database/session directories.

Linux fixture tests cover restart, duplicate requests, stop races, dev reload,
IPC disconnect and actual bundled WebSocket commands. The IPC design is intended
for Windows too, but Windows Ctrl+C, repeated restart and browser resume still
need a real Windows validation. Forced terminal closure, Task Manager kill,
SIGKILL or power loss cannot guarantee cleanup/session persistence. Local file
logs are flushed before exit; remote HTTP log delivery remains best-effort.

## Docker Compose (source repository)

Prepare `config.toml` from `config.example.toml`, then run:

```bash
docker compose build
docker compose up -d
docker compose logs -f atlas-bot
```

The container runs Node directly as the non-root `node` user, with Compose init
for child-process reaping. Camoufox runs without `DISPLAY`; no desktop server,
desktop password, or published browser/remote desktop port are needed. Remove
obsolete desktop variables from your deployment environment. Do not add an
`app.headless` setting: browser mode is enforced by the application.

Keep existing `storage` and `session_data` directories and the `config.toml`
mount. The existing CPU/RAM/PID limits, shared memory, heartbeat healthcheck,
and shutdown grace period are unchanged. Stop with `docker compose stop` to
allow task draining and session persistence; avoid forcing an immediate kill
while business actions are running. Do not run a second bot instance against
the same data concurrently.

The image fetches Camoufox and fingerprint data during build as `node`, into
`/home/node/.cache/camoufox`, so runtime startup does not need to download them.
Do not mount an empty cache over this directory. Firefox/GTK/Mesa shared libraries
are installed without Xvfb, a desktop environment or Chrome. Existing bind mounts
must remain writable by UID/GID 1000, including the `storage` directory for SQLite
WAL/SHM files; image ownership does not fix host bind-mount permissions.

The migration removes Chrome-only flags and the hardcoded Chrome/Windows UA.
Camoufox generates the Firefox identity for the host OS; contexts retain viewport
1366x768, locale `id-ID`, timezone `Asia/Jakarta`, and JSON storage-state paths.
One browser identity is shared by the existing isolated named contexts; this does
not add per-context random fingerprints. Humanization is off and the bundled
uBlock Origin addon is excluded, so no request-blocking addon is introduced.
The fixed Jakarta timezone is intentional regardless of IP. Camoufox is launched
with `i_know_what_im_doing: true` to acknowledge manual settings and suppress its
corresponding leak warnings; this does not correct any actual IP/location mismatch
or suppress all Node warnings. GeoIP/proxies are not enabled automatically.

Back up existing session files before deployment. Cookie/localStorage restoration
still uses Playwright storage-state JSON, but a site can reject a session when
the engine/fingerprint changes. Re-login may be necessary; do not delete sessions
or the database preemptively. Camoufox does not guarantee login, CAPTCHA/OTP
completion, lower resource usage, or Netflix DRM/media playback support.

No sandbox-disabling flags, GPU devices or new security exceptions are added.
Non-root execution alone is not proof of browser sandbox hardening. Workflows requiring
manual interaction with a browser window no longer have a desktop fallback;
verify the login/verification flows you use after release.

## Validation (source repository)

```bash
npm test
npm run build
node scripts/check-lifecycle.mjs
node scripts/check-lifecycle.mjs --source
env -u DISPLAY node --import tsx scripts/check-headless.mts
```

The lifecycle smoke uses a fresh temporary folder, fake key and local WebSocket
server with no business modules; it tests the built launcher/worker without real
credentials. `--source` copies the source into that temporary folder, links the
installed dependencies and also checks dev file reload, without editing your
configuration/source files. The last command requires installed Camoufox and uses only a local HTTP fixture.
It does not start the bot, connect to Shopee/Netflix, or use stored sessions.

To also run Camoufox-backed regression tests for context isolation, JSON session
restoration and the Shopee language modal using offline fixtures:

```bash
env -u DISPLAY ATLAS_BROWSER_TESTS=1 npm test
```

This also tests two real Camoufox standby/resume cycles, page/browser replacement,
session JSON saving and pending-task preservation using local fixtures.
Without this flag, the browser-specific tests are skipped; other tests still run.
The language handler uses dialog role, either title "Select Your Language" or
"Pilih bahasa Anda", and the exact "Bahasa Indonesia" button, not generated CSS classes.
It is registered on every owned Shopee page and dismisses a matching
modal before Playwright actions; it is not a background polling loop and does not
run while the page is idle without actions.

Workload/performance testing on the real server is manual, after release:

1. Check your normal order/chat/follow-up/login/MFA/password workflows.
2. Observe CPU/RAM, errors and stability with the usual workload; record the
   version and comparison conditions if comparing before/after.
3. Report issues without cookies, credentials, OTPs or customer data. Automated
   tests and the local smoke test do not prove live-site compatibility or any
   measured resource savings.
