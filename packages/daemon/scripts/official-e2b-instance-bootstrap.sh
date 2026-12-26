#!/bin/bash
# Add Mikka to an official E2B base, during a derived template build or instance
# fallback. Never overwrite/remove official packages, system files or CLI trees.
set -euo pipefail
# Fixed, secret-free receipts; no extra process or installation work.
mikka_phase_started=${EPOCHREALTIME/./}
mikka_phase_done() {
  local mikka_phase_now=${EPOCHREALTIME/./}
  printf 'mikka-bootstrap-phase %s %s\n' "$1" "$(( (mikka_phase_now - mikka_phase_started) / 1000 ))"
  mikka_phase_started=$mikka_phase_now
}
mikka_link() {
  if [[ -L "$2" ]]; then [[ "$(readlink "$2")" = "$1" ]] || exit 3
  elif [[ -e "$2" ]]; then exit 3
  else ln -s "$1" "$2"; fi
}
mikka_commit=${1:?source commit required}
mikka_sha=${2:?worker digest required}
mikka_kind=${3:?official template kind required}
mikka_mode=${4:-install}
mikka_previous_sha=${5:-}
mikka_prebuild=0
if [[ "$mikka_mode" = prebuild ]]; then mikka_mode=install; mikka_prebuild=1; fi
[[ "$mikka_mode" = install || "$mikka_mode" = stage ]] || exit 2
[[ "$mikka_commit" =~ ^[a-f0-9]{40}$ && "$mikka_sha" =~ ^[a-f0-9]{40}$ ]] || exit 2
[[ "$mikka_kind" = desktop || "$mikka_kind" = claude || "$mikka_kind" = codex ]] || exit 2
[[ "$(uname -s)/$(uname -m)" = Linux/x86_64 ]] || exit 2
mkdir -p /opt/mikka
# Serialize shared runtime mutations while a stale remote bootstrap can still run.
# A bounded wait fails closed instead of corrupting shared archives.
exec 9>/opt/mikka/.official-instance-bootstrap.lock
if ! flock -x -w 240 9; then echo "official instance bootstrap lock unavailable" >&2; exit 4; fi
if [[ "$mikka_mode" = stage ]]; then
  [[ "$mikka_previous_sha" =~ ^[a-f0-9]{40}$ && -f /opt/mikka/worker-source-sha && ! -L /opt/mikka/worker-source-sha ]] || exit 3
  [[ "$(stat -c %u /opt/mikka/worker-source-sha)" = 0 && "$(cat /opt/mikka/worker-source-sha)" = "$mikka_previous_sha" ]] || exit 3
  [[ -x /opt/mikka/runtime/node/bin/node && -L /opt/mikka/worker ]] || exit 3
elif [[ -e /opt/mikka/worker-source-sha || -L /opt/mikka/worker-source-sha ]]; then
  [[ -f /opt/mikka/worker-source-sha && ! -L /opt/mikka/worker-source-sha ]] || exit 3
  if [[ "$(cat /opt/mikka/worker-source-sha)" = "$mikka_sha" ]]; then
    if [[ "$mikka_prebuild" = 0 ]]; then python3 /opt/mikka/runtime/ingress-v1/guard.py verify >/dev/null; fi
    exit 0
  fi
  # A stop inside the final atomic marker write can leave an empty or partial
  # receipt. Resume only when the rest of this exact release already points to
  # it; an unknown or mismatched installation remains refused below.
  [[ -L /opt/mikka/worker && "$(readlink /opt/mikka/worker)" = "/opt/mikka/releases/$mikka_commit/source" ]] || exit 3
fi
# Refuse an unknown installation. Retained/legacy instances are never erased
# or patched into the new runtime; normal scheduling selects a fresh instance.
# A symlink back to this exact release may instead be an interrupted retry.
if [[ "$mikka_mode" = install && ( -e /opt/mikka/worker || -L /opt/mikka/worker ) ]]; then
  [[ -L /opt/mikka/worker && "$(readlink /opt/mikka/worker)" = "/opt/mikka/releases/$mikka_commit/source" ]] || exit 3
fi
mkdir -p /opt/mikka/archives /opt/mikka/runtime /opt/mikka/releases
mikka_destination=/opt/mikka/releases/$mikka_commit
mikka_release=$mikka_destination
mikka_release_ready=0
if [[ -e "$mikka_release" || -L "$mikka_release" ]]; then
  [[ -d "$mikka_release/source" && ! -L "$mikka_release" && ! -L "$mikka_release/source" && -f "$mikka_release/worker-ready.sha" && ! -L "$mikka_release/worker-ready.sha" && -f "$mikka_release/source/.mikka-original-cli.json" && ! -L "$mikka_release/source/.mikka-original-cli.json" ]] || exit 3
  for mikka_owned in "$mikka_release" "$mikka_release/source" "$mikka_release/worker-ready.sha" "$mikka_release/source/.mikka-original-cli.json"; do
    [[ "$(stat -c %u "$mikka_owned")" = 0 ]] || exit 3
  done
  [[ "$(cat "$mikka_release/worker-ready.sha")" = "$mikka_sha" ]] || exit 3
  [[ "$(git -C "$mikka_release/source" rev-parse HEAD)" = "$mikka_commit" ]] || exit 3
  python3 "$mikka_release/source/scripts/e2b/official-files.py" cli-check "$mikka_release/source/.mikka-original-cli.json" --kind "$mikka_kind"
  mikka_release_ready=1
  if [[ "$mikka_mode" = stage ]]; then
    install -d -m 0755 /opt/mikka/runtime/capture-tools
    /opt/mikka/runtime/node/bin/node "$mikka_release/source/packages/daemon/scripts/install-capture-tools.mjs"
    printf 'mikka-official-instance-staged %s %s\n' "$mikka_commit" "$mikka_sha"
    exit 0
  fi
fi
if [[ "$mikka_release_ready" = 0 ]]; then
# A failed fetch/build leaves only a private diagnostic directory. The fixed
# source path becomes visible only after the complete release is ready.
umask 022
mikka_release=$(mktemp -d "/opt/mikka/releases/.stage-$mikka_commit-XXXXXXXX")
mikka_phase_done validation
git -c core.hooksPath=/dev/null init -q "$mikka_release/source"
git -C "$mikka_release/source" -c core.hooksPath=/dev/null remote add origin https://github.com/alexj11324/Mikka.git
git -C "$mikka_release/source" -c core.hooksPath=/dev/null fetch -q --depth=1 origin "$mikka_commit"
git -C "$mikka_release/source" -c core.hooksPath=/dev/null checkout -q --detach FETCH_HEAD
[[ "$(git -C "$mikka_release/source" rev-parse HEAD)" = "$mikka_commit" ]] || exit 3
mikka_actual_sha=$(cd "$mikka_release/source" && python3 scripts/e2b/build-template.py --worker-hash --source-ref HEAD)
[[ "$mikka_actual_sha" = "$mikka_sha" ]] || exit 3
mikka_cli_manifest="$mikka_release/source/.mikka-original-cli.json"
mikka_cli_capture=(cli-capture "$mikka_cli_manifest" --kind "$mikka_kind")
if [[ -f /opt/mikka/worker/.mikka-original-cli.json ]]; then
  mikka_cli_capture+=(--inherit /opt/mikka/worker/.mikka-original-cli.json)
elif [[ -f /opt/mikka/original-cli.json ]]; then
  mikka_cli_capture+=(--inherit /opt/mikka/original-cli.json)
fi
# Legacy instances with no record scan only the original non-/opt PATH before
# adding anything. The candidate owns this inventory; active releases stay intact.
python3 "$mikka_release/source/scripts/e2b/official-files.py" "${mikka_cli_capture[@]}"
mikka_phase_done source
if [[ "$mikka_mode" = install ]]; then
mikka_node_archive=/opt/mikka/archives/node-v24.19.0-linux-x64.tar.xz
curl -fsSL --retry 3 --connect-timeout 20 --max-time 120 https://nodejs.org/dist/v24.19.0/node-v24.19.0-linux-x64.tar.xz -o "$mikka_node_archive"
echo "14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647  $mikka_node_archive" | sha256sum --check --strict
tar -xJf "$mikka_node_archive" -C /opt/mikka/runtime
mikka_link node-v24.19.0-linux-x64 /opt/mikka/runtime/node
export PATH=/opt/mikka/runtime/node/bin:$PATH
mkdir -p /opt/mikka/runtime/bootstrap-home /opt/mikka/runtime/harness-bin
mikka_phase_done node
curl -fsSL --retry 3 --connect-timeout 20 --max-time 120 -H 'Accept: application/octet-stream' https://api.github.com/repos/cli/cli/releases/assets/326964816 -o /opt/mikka/archives/gh_2.83.2_linux_amd64.tar.gz
echo 'ca6e7641214fbd0e21429cec4b64a7ba626fd946d8f9d6d191467545b092015e  /opt/mikka/archives/gh_2.83.2_linux_amd64.tar.gz' | sha256sum --check --strict
tar -xzf /opt/mikka/archives/gh_2.83.2_linux_amd64.tar.gz -C /opt/mikka/runtime
mikka_link /opt/mikka/runtime/gh_2.83.2_linux_amd64/bin/gh /opt/mikka/runtime/harness-bin/gh
mikka_phase_done gh
fi
export PATH=/opt/mikka/runtime/node/bin:$PATH
cd "$mikka_release/source"
# Both a fresh installation and a stage refresh need the pinned pair. The
# versioned private directory is additive; staging never changes active links
# or an official template's FFmpeg/system packages.
install -d -m 0755 /opt/mikka/runtime/capture-tools
node packages/daemon/scripts/install-capture-tools.mjs
mikka_phase_done capture_tools
# pnpm 10 also installs the root importer of a filtered shared-lock workspace.
# Keep the fetched source intact and install only the worker's locked importers.
mikka_install="$mikka_release/worker-install"
(
  umask 022
  python3 packages/daemon/scripts/prepare-worker-install.py "$mikka_release/source" "$mikka_install"
  cd "$mikka_install"
  env HOME=/opt/mikka/runtime/bootstrap-home COREPACK_HOME=/opt/mikka/runtime/corepack corepack pnpm install --filter @mikka/daemon... --frozen-lockfile
)
python3 packages/daemon/scripts/prepare-worker-install.py "$mikka_release/source" "$mikka_install" --link
# Every official kind can serve an authenticated run preview. Keep this pinned
# Python dependency in Mikka's own versioned directory: no apt/system package
# changes and no dependency installation when a person opens the preview.
mikka_preview_deps=/opt/mikka/runtime/preview-python-3.14.0
if [[ ! -e "$mikka_preview_deps" ]]; then
  mikka_preview_stage=$(mktemp -d /opt/mikka/runtime/.preview-python-3.14.0-XXXXXXXX)
  env HOME=/opt/mikka/runtime/bootstrap-home PIP_CACHE_DIR=/opt/mikka/runtime/pip-cache python3 -m pip install --only-binary :all: --disable-pip-version-check --target "$mikka_preview_stage" 'aiohttp==3.14.0'
  env PYTHONPATH="$mikka_preview_stage" python3 -c 'import aiohttp; assert aiohttp.__version__ == "3.14.0"'
  chmod -R go-w "$mikka_preview_stage"
  mv -T --no-clobber "$mikka_preview_stage" "$mikka_preview_deps"
  [[ ! -e "$mikka_preview_stage" ]] || exit 3
fi
[[ -d "$mikka_preview_deps" && ! -L "$mikka_preview_deps" && "$(stat -c %u "$mikka_preview_deps")" = 0 ]] || exit 3
env PYTHONPATH="$mikka_preview_deps" python3 -c 'import aiohttp; assert aiohttp.__version__ == "3.14.0"'
mikka_phase_done dependencies
MIKKA_CLOUD_WORKER_BUILD_SHA="$mikka_sha" node packages/daemon/scripts/build-cloud-worker.mjs
mikka_phase_done build
# Keep missing CLIs in the existing versioned private package store. Previous
# versions stay available to a retained release; official executables are untouched.
mikka_codex=''
if [[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["original"]["codex"] is None)' "$mikka_cli_manifest")" = True ]]; then
  mikka_codex=$(node packages/daemon/harness/cli.mjs /opt/mikka/harness codex)
  chmod -R go+rX /opt/mikka/harness
  if [[ "$mikka_mode" = install ]]; then
    mikka_link "$mikka_codex" /opt/mikka/runtime/harness-bin/codex
    mikka_codex_root=$(dirname "$(dirname "$mikka_codex")")
    if [[ -x "$mikka_codex_root/codex-path/rg" ]]; then mikka_link "$mikka_codex_root/codex-path/rg" /opt/mikka/runtime/harness-bin/rg; fi
  fi
fi
mikka_added_cli=$(/opt/mikka/runtime/node/bin/node --input-type=module - "$mikka_release/source" "$mikka_codex" <<'MIKKA_ADDED_CLI'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
const require = createRequire(join(process.argv[2], 'packages/daemon/package.json'))
const sdk = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'))
const claude = join(dirname(sdk.resolve('@anthropic-ai/claude-agent-sdk-linux-x64/package.json')), 'claude')
console.log(JSON.stringify({ claude_code: realpathSync(claude), ...(process.argv[3] ? { codex: realpathSync(process.argv[3]) } : {}) }))
MIKKA_ADDED_CLI
)
# Hash the real staged binaries, recording their final path before the atomic
# rename. The active worker symlink selects this manifest and rolls it back too.
python3 scripts/e2b/official-files.py cli-finalize "$mikka_cli_manifest" --kind "$mikka_kind" --added "$mikka_added_cli" --relocate-from "$mikka_release" --relocate-to "$mikka_destination"
printf '%s\n' "$mikka_sha" > "$mikka_release/worker-ready.sha"
chmod -R go-w "$mikka_release"
mikka_phase_done cli
chmod 0755 "$mikka_release"
mv -T --no-clobber "$mikka_release" "$mikka_destination"
[[ ! -e "$mikka_release" && ! -L "$mikka_release" ]] || exit 3
if [[ "$mikka_mode" = stage ]]; then
  printf 'mikka-official-instance-staged %s %s\n' "$mikka_commit" "$mikka_sha"
  exit 0
fi
mikka_release=$mikka_destination
fi
cd "$mikka_release/source"
# Staging exits above, an installed marker returns above, and an unknown
# private worker installation is refused. A complete release may be reused here
# while activation resumes idempotently.
# Persist an empty journal before registration/claim. A rejected first claim
# never reaches RunJournal.put(), but a later idle refresh still needs a real
# journal. Existing/legacy worker data is never repaired or overwritten here.
python3 - <<'MIKKA_INITIAL_WORKER_JOURNAL'
import os,pathlib,pwd,stat
home=pathlib.Path('/home/user/.mikka')
account=pwd.getpwnam('user')
empty=b'{"version":1,"runs":{}}\n'
try:
    if home.is_symlink():raise RuntimeError()
    try:home.mkdir(mode=0o700)
    except FileExistsError:pass
    else:os.chown(home,account.pw_uid,account.pw_gid)
    home_fd=os.open(home,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        info=os.fstat(home_fd)
        if info.st_uid!=account.pw_uid or info.st_mode & 0o022:raise RuntimeError()
        try:os.mkdir('worker',mode=0o700,dir_fd=home_fd)
        except FileExistsError:pass
        worker_fd=os.open('worker',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=home_fd)
        try:
            names=os.listdir(worker_fd)
            if names==[]:
                fd=os.open('runs.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=worker_fd)
                try:
                    with os.fdopen(fd,'w') as handle:
                        handle.write(empty.decode());handle.flush()
                        os.fchmod(handle.fileno(),0o600);os.fchown(handle.fileno(),account.pw_uid,account.pw_gid);os.fsync(handle.fileno())
                except Exception:
                    try:os.close(fd)
                    except OSError:pass
                    raise
            elif names==['runs.json']:
                fd=os.open('runs.json',os.O_RDWR|os.O_NOFOLLOW,dir_fd=worker_fd)
                try:
                    info=os.fstat(fd)
                    data=os.pread(fd,len(empty)+1,0)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or len(data)>len(empty) or not empty.startswith(data):raise RuntimeError()
                    if data!=empty:
                        os.ftruncate(fd,0)
                        remaining=memoryview(empty)
                        while remaining:
                            written=os.write(fd,remaining)
                            if written<=0:raise RuntimeError()
                            remaining=remaining[written:]
                    os.fchmod(fd,0o600);os.fchown(fd,account.pw_uid,account.pw_gid);os.fsync(fd)
                finally:os.close(fd)
            else:raise RuntimeError()
            os.fchmod(worker_fd,0o700);os.fchown(worker_fd,account.pw_uid,account.pw_gid);os.fsync(worker_fd)
        finally:os.close(worker_fd)
        os.fsync(home_fd)
    finally:os.close(home_fd)
except Exception:
    raise SystemExit('runtime_initial_journal_refused')
MIKKA_INITIAL_WORKER_JOURNAL
mikka_link "$mikka_release/source" /opt/mikka/worker
mikka_phase_done journal
if [[ "$mikka_kind" = desktop ]]; then
  mkdir -p /opt/mikka/computer/desktop-config/xfce4/xfconf/xfce-perchannel-xml /opt/mikka/computer/desktop-config/autostart
  env HOME=/opt/mikka/runtime/bootstrap-home PIP_CACHE_DIR=/opt/mikka/runtime/pip-cache python3 -m pip install --only-binary :all: --upgrade --target /opt/mikka/computer 'aiohttp==3.13.3'
  cp scripts/e2b/start-desktop.sh scripts/e2b/viewer-gateway.py scripts/e2b/lease-driver.py /opt/mikka/computer/
  cp /home/user/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml /opt/mikka/computer/desktop-config/xfce4/xfconf/xfce-perchannel-xml/
  cp /home/user/.config/autostart/screensaver.desktop /opt/mikka/computer/desktop-config/autostart/
  curl -fsSL --retry 3 --connect-timeout 20 --max-time 120 -H 'Accept: application/octet-stream' https://api.github.com/repos/trycua/cua/releases/assets/661455608 -o /opt/mikka/archives/cua-driver.tar.gz
  echo '31ab9709dd91ce73677e49b9f3e75c6f0d3e4d9625c286c9e58262bfbea698dd  /opt/mikka/archives/cua-driver.tar.gz' | sha256sum --check --strict
  tar -xzf /opt/mikka/archives/cua-driver.tar.gz -C /opt/mikka/computer
  chmod 0755 /opt/mikka/computer/start-desktop.sh /opt/mikka/computer/lease-driver.py
fi
mikka_phase_done desktop
install -d -m 710 -o root -g user /run/mikka-viewer
python3 packages/daemon/scripts/workspace-control-install.py
# The final prebuilt start owns its kernel/boot receipt. An official-instance
# fallback prepares the same policy now, before returning to any credential
# publication or worker launch. Staging exits above and cannot mint this proof.
# The guard needs nftables >= 1.0.6. The desktop base (Ubuntu 22.04) ships
# 1.0.2 and no newer package, and an apt change would alter official files,
# so it gets the pinned private build the guard's tool path looks up first.
if [[ "$mikka_kind" = desktop ]]; then bash packages/daemon/scripts/build-netfilter.sh /opt/mikka/runtime/netfilter; fi
mikka_ingress=/opt/mikka/runtime/ingress-v1
if [[ -e "$mikka_ingress" || -L "$mikka_ingress" ]]; then
  [[ -d "$mikka_ingress" && ! -L "$mikka_ingress" && -f "$mikka_ingress/guard.py" && ! -L "$mikka_ingress/guard.py" ]] || exit 3
  [[ "$(stat -c %u:%g:%a "$mikka_ingress")" = 0:0:755 && "$(stat -c %u:%g:%a "$mikka_ingress/guard.py")" = 0:0:444 ]] || exit 3
  cmp -s packages/daemon/scripts/workspace-ingress.py "$mikka_ingress/guard.py" || exit 3
else
  install -d -m 755 -o root -g root "$mikka_ingress"
  install -m 444 -o root -g root packages/daemon/scripts/workspace-ingress.py "$mikka_ingress/guard.py"
fi
if [[ "$mikka_prebuild" = 0 ]]; then python3 "$mikka_ingress/guard.py" prepare; fi
chmod -R go-w "$mikka_release"
printf '%s\n' "$mikka_sha" > /opt/mikka/.worker-source-sha.next
chmod 0444 /opt/mikka/.worker-source-sha.next
mv -T /opt/mikka/.worker-source-sha.next /opt/mikka/worker-source-sha
mikka_phase_done finalize
printf 'mikka-official-instance-ready %s %s\n' "$mikka_commit" "$mikka_sha"
