#!/usr/bin/env bash
set -euo pipefail

image="${1:?Usage: verify.sh <docker-image>}"

docker run --rm --network none --cap-drop ALL --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 --shm-size=512m \
  "$image" bash -euo pipefail -c '
    node_ver="$(node -v)"
    pnpm_ver="$(pnpm -v)"
    test "$node_ver" = "v24.22.1" || { echo "Expected node v24.22.1, got $node_ver" >&2; exit 1; }
    test "$pnpm_ver" = "10.34.3" || { echo "Expected pnpm 10.34.3, got $pnpm_ver" >&2; exit 1; }
    test "$(command -v node)" = "/usr/local/bin/node" || test "$(readlink -f "$(command -v node)")" = "/usr/local/bin/node"
    test "$PLAYWRIGHT_BROWSERS_PATH" = "/ms-playwright"
    test "$PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD" = "1"

    git --version >/dev/null
    zip -v >/dev/null
    unzip -v >/dev/null
    curl --version >/dev/null

    # Ensure Firefox was stripped and both Chromium + WebKit are pre-baked.
    if compgen -G "/ms-playwright/firefox*" >/dev/null; then
      echo "Unexpected firefox browser left in /ms-playwright" >&2
      exit 1
    fi

    chromium_bin="$(find /ms-playwright -maxdepth 4 -type f \( -name chrome -o -name chrome-headless-shell \) | head -n 1)"
    test -n "$chromium_bin" && test -x "$chromium_bin" || { echo "Missing Chromium binary in /ms-playwright" >&2; exit 1; }
    "$chromium_bin" --version

    # Each WebKit build (minibrowser-gtk, minibrowser-wpe) ships a MiniBrowser wrapper that runs bin/MiniBrowser with
    # LD_LIBRARY_PATH="<dir>/lib:<dir>/sys/lib" (its bundled WebKit libraries). Check every build that way: ldd on the
    # bare bin/MiniBrowser misses those bundled libraries, and `find | head -n 1` picked a wrapper or a bare binary
    # depending on directory order, so the same image passed or failed by chance.
    webkit_bin=""
    for dir in $(find /ms-playwright -mindepth 2 -maxdepth 2 -type d -name "minibrowser-*" | sort); do
      test -x "$dir/MiniBrowser" && test -x "$dir/bin/MiniBrowser" || { echo "Missing WebKit MiniBrowser in $dir" >&2; exit 1; }
      missing="$(LD_LIBRARY_PATH="$dir/lib:$dir/sys/lib" ldd "$dir/bin/MiniBrowser" | grep "not found" || true)"
      if test -n "$missing"; then
        echo "Missing shared library for WebKit ($dir):" >&2
        echo "$missing" >&2
        exit 1
      fi
      webkit_bin="$webkit_bin $dir/MiniBrowser"
    done
    case "$webkit_bin" in *minibrowser-wpe/MiniBrowser*) ;; *) echo "Missing WebKit WPE MiniBrowser in /ms-playwright" >&2; exit 1 ;; esac

    # The baked public workspace: its install is complete for its own lockfile, offline.
    test "$PNPM_HOME" = "/opt/mikka-ci/pnpm"
    test -f /opt/mikka-ci/deps.json && test -d /opt/mikka-ci/Mikka/node_modules/.pnpm
    # Cloudflare Containers refuses a layer with more than 100000 hard links: the baked tree must have none.
    hardlinked="$(find /opt/mikka-ci -xdev -type f -links +1 | head -n 5)"
    test -z "$hardlinked" || { echo "Hard-linked files in /opt/mikka-ci (Cloudflare refuses such layers):" >&2; echo "$hardlinked" >&2; exit 1; }
    (cd /opt/mikka-ci/Mikka && test "$(git rev-parse HEAD)" = "$(node -p "require(\"/opt/mikka-ci/deps.json\").sha")" \
      && pnpm install --frozen-lockfile --ignore-scripts --offline --reporter=silent)

    probe="/tmp/playwright-ci-probe-$$"
    printf "ok\n" > "$probe"
    rm -f "$probe"

    echo "Verified Playwright CI image: node=$node_ver pnpm=$pnpm_ver chromium=$chromium_bin webkit=$webkit_bin"
  '
