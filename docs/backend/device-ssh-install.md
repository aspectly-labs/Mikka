# Local device setup and CLI installation

## Desktop setup

After sign-in, the desktop calls `window.mikka.ssh.autoLocal()`. The existing
namespace exposes only local setup, `state()` and `cancel(id)`. Only the trusted
main frame can call these methods. Desktop never reads SSH config or host keys.

Main reads the current account from the authenticated session. It skips a
connecting daemon or one already owned by that account. For an offline daemon,
it restarts the service first. An unregistered daemon can sign in without
reinstalling. Switching accounts cancels active setup before the next install.

The installer runs in the user's login shell and selects Node using the daemon
manifest. It installs `@aspectlylabs/mikka` under `~/.mikka/npm` with a private
`~/.mikka/npm-cache`, installs the service as a laptop and passes `--dev` for
development builds. Main verifies ownership before returning an online state.
Cancellation waits for the installer process to close.

## Registration

`POST /api/devices/enrollment` requires a fresh, same-origin signed-in session.
Main passes the one-use grant to the daemon on stdin. The grant expires in five
minutes, is hashed at rest and is bound to the session's user.

`mikka daemon login --server <app-url> --registration-token-stdin` exchanges it
at `POST <app-url>/v1/devices/enroll` for a device credential. The database
consumes the grant and issues the credential in one transaction. Concurrent
replays have exactly one winner.

## Adding another machine

Use the [daemon CLI](../../packages/daemon/README.md) on the target machine.
Install `@aspectlylabs/mikka` and run `mikka daemon login --server <app-url>`.
Use the full application URL, including its base path. The retired
`POST /api/devices/ssh` endpoint returns HTTP 410.

`mikka daemon service install --server <app-url> --device-type server` writes a
systemd user unit on Linux or a launchd agent on macOS. The Linux path attempts
`loginctl enable-linger` without prompting. Policy may refuse linger while the
user service still runs. Both managers restart failed processes.
`--device-type server` sets `MIKKA_DEVICE_TYPE=server`. Registration stores this in
`devices.deviceType`. Existing registrations without a reported type default
to laptop. `listDevices` exposes the stored type and detected harnesses.

`sendDeviceCommand({ deviceId, kind })` in `app/actions/agents.ts`, or
`POST /api/devices/:deviceId/commands` with `{kind}`, queues `redetect`, `restart`
or `update`. Both enforce ownership and exclude managed cloud devices.
`GET` on that HTTP route returns the owner's recent command receipts, including
`createdAt`, `completedAt` and `error`. An offline device leaves the command
pending until it reconnects.

The daemon reads commands when the device session opens and on each work
push. It reports command receipts and update failures to the server.
See [device sessions](../../packages/daemon/README.md#the-device-session)
and [automatic updates](../../packages/daemon/README.md#updates) for restart,
backoff and opt-out behavior.

## Verification

- Run `pnpm check:desktop` for local install, repair, cancellation, ownership
  checks, redaction and the main/preload build.
- Daemon tests cover service generation, grant exchange and update ordering.
- Run `pnpm test:device-enrollment-db` with an isolated PostgreSQL 17 loopback
  `E2E_DATABASE_URL` ending in `_e2e` for user binding, expiry, replay,
  command ordering and owner isolation.
- Run `node tests/ssh-install/run.mjs` in a disposable Linux checkout with
  Docker. The runner packs two daemon versions. It pins the container's SSH
  host key and uses reverse forwarding to a local protocol server. The test
  drives the CLI through real systemd installation, enrollment, updates,
  opt-out, failure backoff, restart and uninstall. It checks that user files
  remain in place. CI uses `.github/workflows/ssh-device-backend.yml`.

Set `MIKKA_SSH_TEST_NPM_CACHE` to a prepared npm cache directory if the
container needs an offline initial install. For release instructions, see
[the daemon package](../../packages/daemon/README.md#build-a-release-package).

## Historical evidence

The following records describe earlier revisions, including the former
desktop SSH installer. Use [the acceptance guide](../acceptance.md) for
current checks.

### Local acceptance record — 2026-10-30

- Source: branch `work`, base revision `68054f85`, with the #491 working-tree
  changes in this delivery. No remote CI run or production deployment is claimed.
- Cloud Linux source gates: complete `pnpm check` passed; desktop and daemon
  type checks passed; root and desktop lint passed; both bundles built.
- Focused results: 21 desktop tests, 14 daemon tests, 2 PostgreSQL tests and
  the packaged SSH/systemd acceptance passed.
- Runtime: a fresh privileged disposable Docker host built from
  `node:24-bookworm-slim`, image
  `sha256:11de6963139f8501012c4511b4e7a78e97f3c8da5cbd1746e8ca3190968ff4cc`.
  Database: isolated local PostgreSQL 17, `mikka_491_e2e`, with a disposable
  per-test schema. The test application was a local protocol fixture reached
  through SSH reverse forwarding; no production account or daemon was used.
- Verified the registered device ID, re-detection acknowledgment, a changed
  systemd service PID, re-registration and acknowledgment after restart.
  The final desktop lint cleanup was additionally checked with real child
  process success, failure and timeout tests and a rebuilt desktop bundle.

### Integration review against main `a367418b`

The integration review preserved main's locked device names and token revocation
on removal. It also fixed three concrete paths before merge:

- Removed-device command admission: occurrence 6/10 × impact 4/10 = 24.
  `removeOwnedDevice` retains a tombstone, so filtering only by owner and kind
  still queued unusable commands. Admission now excludes `removedAt` rows;
  PostgreSQL tests exercise the removed target.
- Reinstalling a running systemd unit: occurrence 7/10 × impact 6/10 = 42.
  `enable --now` leaves an already-running process on its old arguments even
  after the unit is rewritten. Installation now explicitly restarts the unit;
  SSH acceptance checks a changed PID on reinstallation.
- Receipt replay: occurrence 10/10 × impact 3/10 = 30. The daemon retains its
  last receipt across heartbeats; an unconditional UPDATE changed completion
  time every heartbeat. Completion updates now affect pending commands only;
  the database replay test verifies a stable timestamp.

Main's preload additionally marks the document's platform. The IPC fixture now
provides that minimal document surface; the post-rebase SSH acceptance passed
locally, including reinstallation. All 29 desktop unit tests passed after the
rebase. PR #511 carries the Git-linked CI evidence for the final revision.

### #540 verification — backend gaps batch

Branch `codex/backend-gaps-538-541`, cloud Linux. Desktop tests pass 32/32;
SSH parsing, key type, cancellation of actual child processes and retry are
covered. Desktop typecheck/lint pass. Packaged SSH acceptance passes through
real OpenSSH, systemd and daemon registration, redetect and restart; the built
preload also exercises host details and fingerprint cancellation/retry.
The disposable container uses the existing `MIKKA_SSH_TEST_NPM_CACHE` path
because this environment does not allow its direct npm registry connection.
No production host or user credential is involved.
