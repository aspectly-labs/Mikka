# Run Eve on an enrolled device

Sign in to Mikka Cloud or your own Mikka server first. Register this computer
with the same server and account. The device runs a packaged Eve process and
talks to a model installed on the computer. The signed-in server stores
conversation state, admits work, checks permissions and receives the result.
Requests from a self-hosted profile go through its own server and gateway.

## Start and stop

Use the [daemon CLI guide](../packages/daemon/README.md#device-local-mikka)
to sign in and start the daemon. Use a separate data directory for each
server and account. With that daemon connected, open another terminal.

```sh
mikka local start --data-dir "$HOME/.mikka-work" --model local-model --model-url http://127.0.0.1:11434/v1
mikka local status --data-dir "$HOME/.mikka-work" --json
mikka local stop --data-dir "$HOME/.mikka-work"
```

Replace `local-model` with the ID of a model installed on this computer.
It must support OpenAI-compatible streaming chat completions and tool calls.
The model server must permit requests on loopback without a provider key.
Some model servers can route requests to external providers. Select local
inference in the model server itself.

The daemon accepts HTTP on IPv4 loopback or `localhost`, port 1024 or above,
and the path `/v1`. It checks `GET /v1/models` without following redirects.
It reports up to 128 model names, including the selected one, to your server.
The local URL stays on this device. Each turn uses a listed, available model.
The daemon never downloads model weights or switches to a cloud model.

Stop disables local Eve for this profile. The next explicit start can reuse
the saved model and endpoint. After a restart, the daemon restores them only
if its server still enables that account and registered device. Signing out
or losing the device session interrupts local inference. Keep the profile
directory private because it contains the device credential and local history.

## Server requirements

A self-hosted server needs device registration, Foreman support and a working
device WebSocket gateway. Use HTTPS with a gateway on the same host and port.
For development a loopback HTTP server can use a loopback WebSocket on the
same port. Include the application base path when signing in. The CLI never
falls back to Mikka Cloud if a self-hosted server is unavailable.

## Build and verify the package

Use Node 24 and the repository's pinned pnpm version.

```sh
pnpm install --frozen-lockfile
pnpm --filter @mikka/daemon build:local
export MIKKA_DAEMON_DIST_DIR=/absolute/path/printed/by/the/build
pnpm --filter @mikka/daemon test:local
```

The build compiles Eve with local workflow storage and places its production
assets under `mikka-local/eve` beside `mikka.js` in the printed package.
Keep the complete package and its dependencies together when installing.
For desktop packaging copy `packages/daemon/dist/mikka-local` to the application
resources directory outside the Electron archive. Pass its absolute path as
`--local-resources` when starting the daemon.

The package test uses the compiled CLI, an isolated device registration,
a real WebSocket and the production Eve runner. A loopback HTTP fixture
supplies the model listing and streaming completion. It exercises a model
switch and delivery back to the selected relay. To verify actual inference,
ask a question in a signed-in desktop session with the installed model running.
