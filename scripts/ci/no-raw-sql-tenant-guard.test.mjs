import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

/**
 * Canonical domain directories that must never introduce raw interpolated or
 * string-concatenated SQL (must use Drizzle ORM query builders or approved scoped readers).
 */
const ZERO_RAW_SQL_DIRS = [
  'lib/threads',
  'lib/bots',
  'lib/subscriptions',
  'lib/billing',
  'lib/environments',
]

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

const RAW_SQL_RULES = [
  {
    id: 'no-drizzle-sql-raw',
    regex: /\bsql\.raw\s*\(/,
    message: 'New domain modules must not call sql.raw(...); use parameterized Drizzle ORM queries',
  },
  {
    id: 'no-interpolated-query-template',
    regex: /\.(?:query|execute)\s*(?:<[^>]*>)?\s*\(\s*`[^`]*\$\{/,
    message: 'New domain modules must not interpolate expressions directly into raw .query()/.execute() template literals',
  },
  {
    id: 'no-concatenated-sql-string',
    regex: /['"`]\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^'"`\n]*['"`]\s*\+/i,
    message: 'New domain modules must not concatenate SQL strings with `+`',
  },
]

function findRawSqlViolations(files) {
  const violations = []
  for (const [filePath, rawSource] of Object.entries(files)) {
    const code = stripComments(rawSource)
    for (const rule of RAW_SQL_RULES) {
      if (rule.regex.test(code)) {
        violations.push({ file: filePath, rule: rule.id, message: rule.message })
      }
    }
  }
  return violations
}

function collectDomainFiles(directories) {
  const collected = {}
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (/\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name) && !/(?:\.test\.|\.spec\.|\.db\.test\.)/.test(entry.name)) {
        const rel = relative(ROOT, fullPath).replaceAll('\\', '/')
        collected[rel] = readFileSync(fullPath, 'utf8')
      }
    }
  }
  for (const dir of directories) walk(join(ROOT, dir))
  return collected
}

// Shrink-only ratchet for pre-existing legacy lib/billing files; zero new files or
// violations may be added, and lib/threads, lib/bots, lib/subscriptions, lib/environments
// are strictly enforced at zero baseline.
const LEGACY_BILLING_RATCHET = new Set([
  'lib/billing/budget-run-labels.ts:no-drizzle-sql-raw',
  'lib/billing/budget-thread-labels.ts:no-drizzle-sql-raw',
  'lib/billing/management.ts:no-interpolated-query-template',
  'lib/billing/overage-window.ts:no-interpolated-query-template',
])

test('new canonical domain directories contain zero new raw interpolated or concatenated SQL', () => {
  const files = collectDomainFiles(ZERO_RAW_SQL_DIRS)
  assert.ok(Object.keys(files).length > 0, 'at least one guarded domain directory must contain files')
  const violations = findRawSqlViolations(files)
  const unexpected = violations.filter(v => !LEGACY_BILLING_RATCHET.has(`${v.file}:${v.rule}`))
  assert.deepEqual(unexpected, [])
})

test('raw-SQL tenant guard catches sql.raw, interpolated templates, and string-concatenated SQL while allowing Drizzle ORM', () => {
  const synthetic = {
    'lib/threads/bad-raw.ts': 'export const q = sql.raw(`SELECT * FROM threads WHERE id = ${id}`)',
    'lib/bots/bad-template.ts': 'await pool.query(`SELECT * FROM bots WHERE workspace_id = ${workspaceId}`)',
    'lib/billing/bad-concat.ts': 'const stmt = "SELECT * FROM usage WHERE id = " + id',
    'lib/threads/good-drizzle.ts': [
      '// Never use sql.raw() or pool.query(`SELECT ... ${id}`).',
      'export const rows = await db.select().from(threads).where(eq(threads.workspaceId, workspaceId))',
    ].join('\n'),
  }
  const violations = findRawSqlViolations(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'lib/billing/bad-concat.ts:no-concatenated-sql-string',
      'lib/bots/bad-template.ts:no-interpolated-query-template',
      'lib/threads/bad-raw.ts:no-drizzle-sql-raw',
    ],
  )
})
