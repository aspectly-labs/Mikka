import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import {
  findPolling,
  pollingAllowlist,
  pollingRoots,
  staleAllowlistEntries,
} from '../polling-policy.mjs'

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

// Ratchet ceilings for scripts/polling-policy.mjs (#1212).
// These bounds only move down: when a poller is replaced by live push,
// lower the ceiling here alongside removing or shrinking its allowlist entry.
const MAX_ALLOWLIST_ENTRIES = 72
const MAX_ALLOWLIST_HITS = 96
const MAX_TRACKED_DB_ENTRIES = 8
const MAX_TRACKED_DB_HITS = 10

const REQUIRED_IDLE_BUDGET_PAGES = [
  'board',
  'task-detail',
  'bot-chat',
  'devices',
  'artifact-viewer',
  'nav-bot-list',
  'group-chat',
  'subscription-settings',
  'pull-request-badge',
  'automations',
  'automation-editor',
]

test('tests/idle-request-budget.json keeps every tracked page at zero idle requests', () => {
  const budget = JSON.parse(read('tests/idle-request-budget.json'))
  assert.equal(typeof budget.pages, 'object')
  assert.notEqual(budget.pages, null)
  assert.equal(Array.isArray(budget.pages), false)

  for (const page of REQUIRED_IDLE_BUDGET_PAGES) {
    assert.ok(Object.hasOwn(budget.pages, page), `missing tracked idle-budget page: ${page}`)
  }

  for (const [page, endpoints] of Object.entries(budget.pages)) {
    assert.equal(typeof endpoints, 'object', `${page}: budget must be an object`)
    assert.notEqual(endpoints, null, `${page}: budget must not be null`)
    assert.equal(Array.isArray(endpoints), false, `${page}: budget must not be an array`)
    assert.deepEqual(
      endpoints,
      {},
      `${page}: idle request budget has already reached 0 and must not regress (${JSON.stringify(endpoints)})`,
    )
  }
})

test('pollingAllowlist obeys non-increasing ceilings and stays clean of live-push and UI roots', () => {
  const entries = Object.entries(pollingAllowlist)
  const totalHits = entries.reduce((sum, [, entry]) => sum + entry.hits, 0)
  const dbEntries = entries.filter(([, entry]) => entry.tracking === '#1212')
  const dbHits = dbEntries.reduce((sum, [, entry]) => sum + entry.hits, 0)
  const uiTimerEntries = entries.filter(([, entry]) => entry.kind === 'ui-timer')

  assert.ok(
    entries.length <= MAX_ALLOWLIST_ENTRIES,
    `pollingAllowlist grew to ${entries.length} entries (ceiling ${MAX_ALLOWLIST_ENTRIES}); replace polling with live push instead`,
  )
  assert.ok(
    totalHits <= MAX_ALLOWLIST_HITS,
    `pollingAllowlist grew to ${totalHits} total hits (ceiling ${MAX_ALLOWLIST_HITS})`,
  )
  assert.ok(
    dbEntries.length <= MAX_TRACKED_DB_ENTRIES,
    `#1212 database pollers grew to ${dbEntries.length} files (ceiling ${MAX_TRACKED_DB_ENTRIES})`,
  )
  assert.ok(
    dbHits <= MAX_TRACKED_DB_HITS,
    `#1212 database pollers grew to ${dbHits} hits (ceiling ${MAX_TRACKED_DB_HITS})`,
  )
  assert.deepEqual(uiTimerEntries.map(([file]) => file), [], 'no ui-timer allowlist entries should be reintroduced')

  for (const [file] of entries) {
    assert.doesNotMatch(
      file,
      /^(?:lib\/live\/|app\/|components\/|hooks\/)/,
      `${file}: live-push transport and UI roots must not carry polling allowlist entries`,
    )
  }

  assert.deepEqual(staleAllowlistEntries(), [])
})

test('lib/live/ source files remain strictly free of polling sites', () => {
  for (const root of ['app/', 'lib/', 'packages/', 'apps/', 'workflows/', 'cloudflare/', 'scripts/', 'services/', 'deploy/']) {
    assert.ok(pollingRoots.includes(root), `pollingRoots must cover ${root}`)
  }

  const liveDir = new URL('../../lib/live/', import.meta.url)
  const sourceFiles = readdirSync(liveDir)
    .filter(name => /\.[cm]?[jt]sx?$/.test(name) && !/\.(?:test|db\.test|test-support)\.[cm]?[jt]sx?$/.test(name))
    .sort()

  assert.ok(sourceFiles.length > 0, 'expected lib/live/ source files')
  for (const name of sourceFiles) {
    const rel = `lib/live/${name}`
    const hits = findPolling(rel, read(rel))
    assert.deepEqual(
      hits.map(hit => `${hit.file}:${hit.line}:${hit.column} ${hit.rule}`),
      [],
      `${rel} must remain polling-free`,
    )
  }
})

test('lib/live/ core contracts keep zero-polling SWR defaults, post-commit notify, and bounded gateway sends', () => {
  const listRead = read('lib/live/list-read.ts')
  assert.match(
    listRead,
    /export const liveListReadOptions\s*=\s*\{[^}]*refreshInterval:\s*0[^}]*revalidateOnFocus:\s*false[^}]*revalidateOnReconnect:\s*false[^}]*shouldRetryOnError:\s*false[^}]*\}/,
    'liveListReadOptions must keep polling and focus/reconnect refetch disabled',
  )

  const publish = read('lib/live/publish.ts')
  assert.match(publish, /bumpLiveRevisions\(/, 'sendLiveTargets must raise revisions before fan-out')
  assert.match(publish, /withLiveRevisions\(/, 'sendLiveTargets must attach raised revisions to outgoing invalidations')

  const notify = read('lib/live/notify.ts')
  assert.match(notify, /afterJob\('after:live-notify'/, 'scheduleLive must defer invalidation delivery via afterJob')
  assert.match(notify, /withoutDatabaseClient\(\(\) => withoutWorkspaceTransaction\(work\)\)/, 'scheduleLive must detach DB/workspace transaction scopes')
  assert.match(notify, /AbortSignal\.timeout\(/, 'gateway push must enforce a bounded request timeout')
  assert.match(notify, /for\s*\(\s*let\s+attempt\s*=\s*0;\s*attempt\s*<\s*3;\s*attempt\+\+\s*\)/, 'gateway push retries must stay bounded to <= 3 attempts')

  const revisions = read('lib/live/revisions.ts')
  assert.match(revisions, /ORDER BY k, i/, 'bumpLiveRevisions must upsert in deterministic key order to prevent deadlocks')
  assert.match(revisions, /Number\.isSafeInteger\(revision\)/, 'readLiveRevisions must validate positive safe integer revisions')
})

test('CI keeps both polling-policy and live-push-budget guards wired', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts['test:ui-policy'] ?? '', /scripts\/polling-policy\.test\.mjs/)

  const tasks = JSON.parse(read('scripts/ci/tasks.json'))
  assert.equal(tasks['core-triage']?.command, 'node --test scripts/ci/*.test.mjs')
})
