# Thread writer verification

Checked local commit `db24f07904baab6830c4c8c95db7f848df5563d0` against `e8c11e966a7f2b3da8812629cad6660216308802` (#4588), including #4586 (`454233df1`). Node 24.19.0 and PostgreSQL 17.11 on Linux. The test tree matched the committed files. No deployment or remote writes.

## Scope and results

- **Import**. A synthetic Better Auth session called the production POST handler inside the API request scope. Two concurrent submissions returned HTTP 200 with the same run ID and exactly one replay. The database contained one owned work thread and one run linked to it, with the original historical dates, compact title and generated title source. Replay in a different authorized workspace and selection of an unavailable workspace both returned HTTP 403.
- **Revocation**. A request stream suspended the member as the server read the body, after initial workspace selection. Before the correction the route rejected with `ActionFailureError('workspaceAccessDenied')` at the membership recheck. After the correction the same test returned HTTP 403 with the exact workspace denial code and no extra run. The route rethrows unrelated exceptions.
- **Eve Factory**. Two PostgreSQL transactions attempted the same queue operation. One committed and the other rejected with `eveFactoryRouteMismatch`. The losing transaction left no extra thread. A mismatched source was rejected. A same-task continuation reused the root thread and preserved the Bot, Environment, device and repository bindings. Rolling back that continuation left one run and one thread. This exercises queue admission directly, without contacting a model provider or provisioning a machine.
- **History and migration**. The existing dual-database first Bot upgrade test, idempotent backfill, cross-workspace checks, and stop after 65 continuations passed. Historical null bindings and the group-chat status path remain outside this change.
- **Queue compatibility**. Nine keyed comparisons matched the previous run UUID and full advisory lock digest. Three unkeyed checks returned fresh IDs with no digest. The tests retain the normal cloud queue lock, dispatch replay and denied-access coverage.

## Reproduction

Use a clean, isolated local PostgreSQL 17 fixture with the application and workspace schema at the same loopback URL, database name ending in `_e2e`, and permission for the dual-database fixture to create and remove its two disposable databases. The run used a dedicated clone of the validation template. Set `E2E_DATABASE_URL`, `MIKKA_DATABASE_URL` and `DATABASE_URL` to that same local URL. No URL, session or account values are included here.

```sh
export REQUIRE_DB=1
node --test-reporter=tap --experimental-test-module-mocks --test-force-exit --import ./tests/support/server-only.mjs --import tsx --test --test-concurrency=1 tests/thread-first-schema.db.test.ts lib/factory/task-dispatch.db.test.ts lib/agent-history-import.test.ts lib/eve/factory/contract.test.ts lib/threads/runtime-wiring.test.ts lib/threads/read.test.ts lib/run-origin-writes.test.ts lib/run-credential-source.test.ts tests/cloud-dispatch-startup.test.ts
```

Exit 0. 108 passed, 0 failed, 0 skipped. The dedicated database was removed after verification.

```sh
base=e8c11e966a7f2b3da8812629cad6660216308802
git diff --check "$base" HEAD
node_modules/.bin/oxlint --deny-warnings $(git diff --name-only "$base" HEAD)
node --input-type=module -e "import {runSemanticLint} from './scripts/semantic-lint/index.mjs'; for (const root of process.argv.slice(1)) {const report=runSemanticLint({root}); console.log(root, report.totalFindings); if(report.totalFindings) process.exitCode=1}" $(git diff --name-only "$base" HEAD)
```

The targeted lint checks passed for all 11 changed files. Full repository checks, generated routes and baseline updates are handled by integration.

```sh
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cloudTaskIdentity } from './lib/computer/cloud-task-target.ts'
for (const owner of ['synthetic-owner', '用户', 'alice"\\']) {
  for (const key of ['factory:10000000-0000-4000-8000-000000000003', '回放', 'x'.repeat(256)]) {
    const digest = createHash('sha256').update(JSON.stringify([owner, key])).digest('hex')
    const runId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
    assert.deepEqual(cloudTaskIdentity(owner, key), { digest, runId })
  }
  const unkeyed = cloudTaskIdentity(owner)
  assert.equal(unkeyed.digest, undefined)
  assert.notEqual(unkeyed.runId, cloudTaskIdentity(owner).runId)
}
console.log('9 keyed + 3 unkeyed comparisons passed')
JS
```
