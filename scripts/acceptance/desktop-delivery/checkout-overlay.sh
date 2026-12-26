#!/usr/bin/env bash
# The official package retains the exact selected frontend while main may advance.
set -euo pipefail
umask 077
stage=CHECK_INPUTS
trap 'echo "::error::OFFICIAL_UI_${stage}_FAILED" >&2' ERR
[[ "$EXPECTED_OVERLAY_SHA" =~ ^[0-9a-f]{40}$ ]]
stage=CHECKOUT_APPROVED_FRONTEND
node --input-type=module - <<'JS'
import { execFileSync } from 'node:child_process'
import { checkoutFrontend, childEnvironment } from './scripts/cloudflare-ci.mjs'
const product = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
await checkoutFrontend(childEnvironment(process.env, product, process.env.EXPECTED_OVERLAY_SHA))
JS
