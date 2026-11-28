# Bot2 Setup Guide

Before starting the app, prepare the target machine first.

## Requirements

1. Install Node.js on your operating system.
2. Install Google Chrome on your operating system.
3. Make sure you have internet access for `npm install`.

Chrome runs **headless-only**. A graphical desktop or display server is not
required, including on Ubuntu Server. There is no remote desktop endpoint.

## Setup

1. Open a terminal in this folder.
2. Review and update `config.toml` before running the app. Set `[app].api_base_url` to a hostname or `host:port` only, without `https://`, `wss://`, or any path.
3. Install dependencies:

```bash
npm install
```

4. Start the app:

```bash
npm run start
```

## Notes

- Install Node.js using the official installer for Windows, macOS, or Linux.
- Install Google Chrome before starting the app because Playwright is configured to use Chrome.
- If you move this package to another machine or operating system, run `npm install` again on that target machine.

## Docker Compose (source repository)

Prepare `config.toml` from `config.example.toml`, then run:

```bash
docker compose build
docker compose up -d
docker compose logs -f atlas-bot
```

The container runs Node directly as the non-root `node` user, with Compose init
for child-process reaping. Chrome runs without `DISPLAY`; no desktop packages,
desktop password, or published browser/remote desktop port are needed. Remove
obsolete desktop variables from your deployment environment. Do not add an
`app.headless` setting: browser mode is enforced by the application.

Keep existing `storage` and `session_data` directories and the `config.toml`
mount. The existing CPU/RAM/PID limits, shared memory, heartbeat healthcheck,
and shutdown grace period are unchanged. Stop with `docker compose stop` to
allow task draining and session persistence; avoid forcing an immediate kill
while business actions are running. Do not run a second bot instance against
the same data concurrently.

Non-root execution alone does not enable Chrome's sandbox. This migration
does not change sandbox policy or expose GPU devices. Workflows requiring
manual interaction with a browser window no longer have a desktop fallback;
verify the login/verification flows you use after release.

## Validation (source repository)

```bash
npm test
npm run build
env -u DISPLAY node --import tsx scripts/check-headless.mts
```

The last command requires installed Chrome and uses only a local HTTP fixture.
It does not start the bot, connect to Shopee/Netflix, or use stored sessions.

To also run Chrome-backed regression tests for the Shopee language modal using
offline HTML fixtures:

```bash
env -u DISPLAY ATLAS_BROWSER_TESTS=1 npm test
```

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
