#!/usr/bin/env bash
# The caller has already built the actual App/Eve with this same Node process
# version and prepared its disposable PostgreSQL fixture.
set -euo pipefail
node scripts/runtime-compatibility-smoke.mjs
node --test scripts/start-app.test.mjs scripts/node22-test-compat.test.mjs scripts/node-runtime-compat.test.mjs
pnpm test:eve
pnpm --filter @mikka/daemon test
node --import tsx --test apps/desktop/src/main/ssh-install.test.ts apps/desktop/src/main/local-install.test.ts
