// Static Drizzle SQL migration hygiene guard for drizzle/*.sql.
// Enforces:
// 1. Every CREATE/DROP INDEX CONCURRENTLY migration declares `-- migrate: no-transaction`
//    in its header comments (before the first SQL statement).
// 2. Every destructive DROP TABLE / DROP COLUMN / TRUNCATE migration includes an explicit
//    Expand-Migrate-Contract compatibility note (`-- compat: ...` / `-- contract: ...` /
//    `-- r4-retire: ...`) and uses `IF EXISTS` for DROP TABLE / DROP COLUMN.
// Immutable historical migrations applied before this guard are frozen in exact allowlists.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const DIRECTIVE_NO_TX_RE = /^--\s*migrate:\s*no-transaction\s*$/i
const COMPAT_ANNOTATION_RE = /^--\s*(?:compat|contract|r4-retire)\s*:\s*\S+/im
const CONCURRENT_INDEX_RE = /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\s+CONCURRENTLY\b/i
const DROP_TABLE_RE = /\bDROP\s+TABLE\b(?!\s+IF\s+EXISTS\b)/i
const DROP_COLUMN_RE = /\bDROP\s+COLUMN\b(?!\s+IF\s+EXISTS\b)/i
const ANY_DESTRUCTIVE_DROP_RE = /\b(?:DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE\s+TABLE)\b/i

// Frozen immutable historical migrations from before this hygiene guard (ratchet: never grow).
const HISTORICAL_CONCURRENTLY_NO_DIRECTIVE = new Set([
  'drizzle/20261026013001_issue_search_title_idx.sql',
  'drizzle/20261026013002_issue_search_recent_idx.sql',
  'drizzle/20261026013003_issue_search_number_idx.sql',
])

const HISTORICAL_DESTRUCTIVE_DROPS = new Set([
  'drizzle/20261023170500_drop_decision_calls.sql',
  'drizzle/20261029043634_group_turns.sql',
  'drizzle/20261030204829_workspace_app_policies.sql',
  'drizzle/20261030204833_workspace_audit_events.sql',
  'drizzle/20261030204834_personal_access_tokens.sql',
  'drizzle/20261030204835_workspace_secrets_env.sql',
  'drizzle/20261030204836_agent_tool_approval_input_digest.sql',
  'drizzle/20261101020000_drop_unmerged_branch_schema.sql',
  'drizzle/20261101140100_user_e2b_keys.sql',
  'drizzle/20261102220000_workspace_secret_notes.sql',
  'drizzle/20261102230000_user_secrets.sql',
  'drizzle/20261111080200_api_tokens.sql',
  'drizzle/20261120044938_agent_bot_interop.sql',
  'drizzle/20261122000000_drop_workspace_subscription_shares.sql',
  'drizzle/20261123210100_bot_chat_revisions.sql',
  'drizzle/20261124035101_mobile_refresh_tokens.sql',
])

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
}

function hasHeaderNoTransactionDirective(sql) {
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('--')) {
      if (DIRECTIVE_NO_TX_RE.test(line)) return true
      continue
    }
    // Stop once the first non-comment SQL token begins.
    break
  }
  return false
}

function auditMigrationSql(file, sql, { allowHistorical = false } = {}) {
  const violations = []
  const body = stripSqlComments(sql)

  if (CONCURRENT_INDEX_RE.test(body) && !hasHeaderNoTransactionDirective(sql)) {
    if (!allowHistorical || !HISTORICAL_CONCURRENTLY_NO_DIRECTIVE.has(file)) {
      violations.push({ file, rule: 'concurrent-index-requires-no-transaction' })
    }
  }

  if (ANY_DESTRUCTIVE_DROP_RE.test(body)) {
    const isHistorical = allowHistorical && HISTORICAL_DESTRUCTIVE_DROPS.has(file)
    if (!isHistorical && !COMPAT_ANNOTATION_RE.test(sql)) {
      violations.push({ file, rule: 'destructive-drop-requires-compat-note' })
    }
    if (!isHistorical && (DROP_TABLE_RE.test(body) || DROP_COLUMN_RE.test(body))) {
      violations.push({ file, rule: 'destructive-drop-requires-if-exists' })
    }
  }

  return violations
}

function trackedMigrations() {
  return execFileSync('git', ['ls-files', 'drizzle/*.sql'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
}

test('all tracked drizzle/*.sql migrations satisfy concurrency and destructive-drop hygiene rules', () => {
  const files = trackedMigrations()
  assert.ok(files.length > 0, 'expected tracked drizzle/*.sql migrations')
  const violations = []
  for (const file of files) {
    violations.push(...auditMigrationSql(file, readFileSync(file, 'utf8'), { allowHistorical: true }))
  }
  assert.deepEqual(violations, [])
})

test('auditMigrationSql enforces header -- migrate: no-transaction for CONCURRENTLY indexes', () => {
  const missingDirective = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON t (col);'
  const lateDirective = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON t (col);\n-- migrate: no-transaction\n'
  const validDirective = '-- migrate: no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON t (col);'

  assert.deepEqual(auditMigrationSql('drizzle/20261206000001_idx.sql', missingDirective), [
    { file: 'drizzle/20261206000001_idx.sql', rule: 'concurrent-index-requires-no-transaction' },
  ])
  assert.deepEqual(auditMigrationSql('drizzle/20261206000002_idx.sql', lateDirective), [
    { file: 'drizzle/20261206000002_idx.sql', rule: 'concurrent-index-requires-no-transaction' },
  ])
  assert.deepEqual(auditMigrationSql('drizzle/20261206000003_idx.sql', validDirective), [])
})

test('auditMigrationSql requires compat annotation and IF EXISTS on destructive DROP statements', () => {
  const bareDrop = 'ALTER TABLE threads DROP COLUMN legacy_col;'
  const dropNoCompat = 'DROP TABLE IF EXISTS legacy_tmp;'
  const validContractDrop = [
    '-- compat: R4 contract phase for #4072 after zero-caller verification',
    'ALTER TABLE threads DROP COLUMN IF EXISTS legacy_col;',
  ].join('\n')
  const commentOnly = '-- Do not DROP TABLE or CREATE INDEX CONCURRENTLY casually\nSELECT 1;'

  assert.deepEqual(
    auditMigrationSql('drizzle/20261206000010_drop.sql', bareDrop).map(v => v.rule).sort((a, b) => a.localeCompare(b)),
    ['destructive-drop-requires-compat-note', 'destructive-drop-requires-if-exists'],
  )
  assert.deepEqual(auditMigrationSql('drizzle/20261206000011_drop.sql', dropNoCompat), [
    { file: 'drizzle/20261206000011_drop.sql', rule: 'destructive-drop-requires-compat-note' },
  ])
  assert.deepEqual(auditMigrationSql('drizzle/20261206000012_drop.sql', validContractDrop), [])
  assert.deepEqual(auditMigrationSql('drizzle/20261206000013_noop.sql', commentOnly), [])
})
