import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_SCAN_ROOTS,
  REPO_ROOT,
  RULES,
  globToRegExp,
  isAllowedPath,
  parseAllowDirectives,
  parseArgs,
  runSemanticLint,
} from './index.mjs'
import noDirectTenantSqlRule from './rules/no-direct-tenant-sql.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.join(HERE, 'index.mjs')
const FIXTURES_DIR = path.join(HERE, 'fixtures')

function runCli(args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
  })
  assert.equal(res.error, undefined, `semantic-lint CLI failed to spawn: ${res.error?.message}`)
  return res
}

function withTempWorkspace(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mikka-semantic-lint-'))
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath)
      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, content, 'utf8')
    }
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('all semantic rules export clean { name, description, allowlist, check } contracts', () => {
  assert.deepEqual(
    RULES.map(rule => rule.name),
    [
      'no-hardcoded-business-policy',
      'no-mode-flags',
      'no-provider-or-plan-special-casing',
      'no-constant-stub-tests',
      'no-direct-tenant-sql',
    ],
  )
  for (const rule of RULES) {
    assert.equal(typeof rule.name, 'string')
    assert.ok(rule.description.length > 20, `${rule.name} should have a clear description`)
    assert.ok(Array.isArray(rule.allowlist), `${rule.name}.allowlist must be an array`)
    assert.equal(typeof rule.check, 'function', `${rule.name}.check must be a function`)
  }
  assert.deepEqual(DEFAULT_SCAN_ROOTS, [
    'app',
    'apps/api',
    'apps/desktop',
    'apps/eve',
    'apps/frontend/src',
    'cloudflare',
    'lib',
    'packages',
    'services',
    'tests',
    'workflows',
  ])
})

test('globToRegExp and isAllowedPath handle root, nested, and wildcard globs accurately', () => {
  assert.equal(globToRegExp('lib/billing/**').test('lib/billing/catalog.ts'), true)
  assert.equal(globToRegExp('lib/billing/**').test('lib/billing/nested/stripe.ts'), true)
  assert.equal(globToRegExp('lib/billing/**').test('lib/billing-extra/foo.ts'), false)
  assert.equal(globToRegExp('**/*.test.*').test('foo.test.ts'), true)
  assert.equal(globToRegExp('**/*.test.*').test('lib/a/b/foo.db.test.ts'), true)
  assert.equal(isAllowedPath('lib/model-api-key-chat.ts', ['lib/model-api-key*.ts']), true)
  assert.equal(isAllowedPath('lib/workflow/checkout.ts', ['lib/billing/**']), false)
})

test('fixture suite: no-hardcoded-business-policy flags positive.ts and passes negative.ts', () => {
  const report = runSemanticLint({
    root: path.join(FIXTURES_DIR, 'no-hardcoded-business-policy'),
    rules: ['no-hardcoded-business-policy'],
    mode: 'error',
  })
  assert.equal(report.filesScanned, 2)
  assert.equal(report.totalFindings, 17)
  assert.equal(report.byRule['no-hardcoded-business-policy'], 17)
  assert.ok(report.findings.every(f => f.file === 'positive.ts'))
  assert.equal(report.findings.some(f => f.file === 'negative.ts'), false)
})

test('fixture suite: no-mode-flags flags positive.ts and passes negative.ts', () => {
  const report = runSemanticLint({
    root: path.join(FIXTURES_DIR, 'no-mode-flags'),
    rules: ['no-mode-flags'],
    mode: 'error',
  })
  assert.equal(report.filesScanned, 2)
  assert.equal(report.totalFindings, 10)
  assert.equal(report.byRule['no-mode-flags'], 10)
  assert.ok(report.findings.every(f => f.file === 'positive.ts'))
  assert.equal(report.findings.some(f => f.file === 'negative.ts'), false)
})

test('fixture suite: no-provider-or-plan-special-casing flags positive.ts and passes negative.ts', () => {
  const report = runSemanticLint({
    root: path.join(FIXTURES_DIR, 'no-provider-or-plan-special-casing'),
    rules: ['no-provider-or-plan-special-casing'],
    mode: 'error',
  })
  assert.equal(report.filesScanned, 2)
  assert.equal(report.totalFindings, 16)
  assert.equal(report.byRule['no-provider-or-plan-special-casing'], 16)
  assert.ok(report.findings.every(f => f.file === 'positive.ts'))
  assert.equal(report.findings.some(f => f.file === 'negative.ts'), false)
})

test('fixture suite: no-constant-stub-tests flags positive.test.ts and passes negative.test.ts', () => {
  const report = runSemanticLint({
    root: path.join(FIXTURES_DIR, 'no-constant-stub-tests'),
    rules: ['no-constant-stub-tests'],
    mode: 'error',
  })
  assert.equal(report.filesScanned, 2)
  assert.equal(report.totalFindings, 6)
  assert.equal(report.byRule['no-constant-stub-tests'], 6)
  assert.ok(report.findings.every(f => f.file === 'positive.test.ts'))
  assert.equal(report.findings.some(f => f.file === 'negative.test.ts'), false)
})

test('CLI flags: --mode=warn exits 0, --mode=error exits 1, --json outputs exact schema, and --rule filters rules', () => {
  const fixtureDir = path.join(FIXTURES_DIR, 'no-mode-flags')

  const warnRes = runCli(['--mode=warn', '--json', '--root', fixtureDir, '--rule', 'no-mode-flags'])
  assert.equal(warnRes.status, 0, `warn mode must exit 0; stderr=${warnRes.stderr}`)
  const warnJson = JSON.parse(warnRes.stdout)
  assert.equal(warnJson.mode, 'warn')
  assert.equal(warnJson.filesScanned, 2)
  assert.equal(warnJson.totalFindings, 10)
  assert.deepEqual(warnJson.byRule, { 'no-mode-flags': 10 })
  assert.equal(warnJson.findings.length, 10)
  for (const finding of warnJson.findings) {
    assert.equal(typeof finding.rule, 'string')
    assert.equal(typeof finding.file, 'string')
    assert.equal(typeof finding.line, 'number')
    assert.equal(typeof finding.column, 'number')
    assert.equal(typeof finding.message, 'string')
  }

  const errorRes = runCli(['--mode=error', '--json', '--root', fixtureDir, '--rule=no-mode-flags'])
  assert.equal(errorRes.status, 1, 'error mode must exit 1 when findings exist')
  const errorJson = JSON.parse(errorRes.stdout)
  assert.equal(errorJson.mode, 'error')
  assert.equal(errorJson.totalFindings, 10)

  const multiRule = parseArgs(['--mode', 'warn', '--rule', 'no-mode-flags,no-constant-stub-tests', '--json'])
  assert.equal(multiRule.mode, 'warn')
  assert.equal(multiRule.json, true)
  assert.deepEqual(multiRule.rules, ['no-mode-flags', 'no-constant-stub-tests'])

  const badRule = runCli(['--rule', 'nonexistent-rule'])
  assert.equal(badRule.status, 2)
  assert.match(badRule.stderr, /Unknown rule/)

  const badMode = runCli(['--mode=strict'])
  assert.equal(badMode.status, 2)
  assert.match(badMode.stderr, /Invalid --mode/)
})

test('inline justification directives allow reasoned suppressions and reject bare disable comments', () => {
  withTempWorkspace(
    {
      'lib/with-reason.ts': [
        '// semantic-lint-allow: no-hardcoded-business-policy — legacy backfill default pending migration #3342',
        'export const TRIAL_DAYS = 14',
        'export const isHostedMode = false // semantic-lint-allow: no-mode-flags — temporary adapter shim until #3399',
        'export const docString = "// semantic-lint-allow: no-mode-flags"',
      ].join('\n'),
      'lib/bare-disable.ts': [
        '// semantic-lint-allow: no-mode-flags',
        'export const isHostedMode = true',
      ].join('\n'),
      'lib/empty-reason.ts': [
        '// semantic-lint-allow: no-hardcoded-business-policy —   ',
        'export const DISCOUNT_PERCENT = 25',
      ].join('\n'),
      'lib/wrong-rule-reason.ts': [
        '// semantic-lint-allow: no-mode-flags — valid reason for a different rule',
        'export const DISCOUNT_PERCENT = 25',
      ].join('\n'),
    },
    dir => {
      const reasoned = runSemanticLint({
        root: path.join(dir, 'lib', 'with-reason.ts'),
      })
      assert.equal(reasoned.totalFindings, 0)

      // Test parsing comments directly ignores string literals
      const parsed = parseAllowDirectives('export const s = "// semantic-lint-allow: no-mode-flags"')
      assert.equal(parsed.invalidDirectives.length, 0)
      assert.equal(parsed.allowedByLine.size, 0)

      const full = runSemanticLint({ root: dir })
      const byFile = new Map()
      for (const f of full.findings) {
        byFile.set(f.file, (byFile.get(f.file) ?? []).concat(f))
      }

      assert.equal(byFile.get('lib/with-reason.ts'), undefined)

      // Bare disable comment: fails both for bare directive AND unsuppressed violation
      const bareFindings = byFile.get('lib/bare-disable.ts') ?? []
      assert.equal(bareFindings.length, 2)
      assert.ok(bareFindings.some(f => f.message.includes('Bare semantic-lint-allow directive')))
      assert.ok(bareFindings.some(f => f.message.includes('Mode flag "isHostedMode"')))

      // Empty reason after dash: rejected as bare disable AND violation remains active
      const emptyFindings = byFile.get('lib/empty-reason.ts') ?? []
      assert.equal(emptyFindings.length, 2)
      assert.ok(emptyFindings.some(f => f.message.includes('Bare semantic-lint-allow directive')))
      assert.ok(emptyFindings.some(f => f.message.includes('DISCOUNT_PERCENT')))

      // Reason targeting wrong rule does not suppress DISCOUNT_PERCENT
      const wrongRuleFindings = byFile.get('lib/wrong-rule-reason.ts') ?? []
      assert.equal(wrongRuleFindings.length, 1)
      assert.equal(wrongRuleFindings[0].rule, 'no-hardcoded-business-policy')
    },
  )

  // Template-literal spoofing must NEVER suppress a violation or trigger false invalid directives,
  // and valid directives after interpolated templates must still work (AST-backed parser).
  withTempWorkspace(
    {
      'lib/template-spoof.ts': [
        'const msg = `hello ${1}',
        '// semantic-lint-allow: no-mode-flags — spoofed inside template string',
        '`; export const isHostedMode = true',
      ].join('\n'),
      'lib/after-template.ts': [
        'export const label = (name: string) => `hello ${name}`',
        '// semantic-lint-allow: no-mode-flags — valid suppression after interpolated template',
        'export const isHostedMode = false',
      ].join('\n'),
      'lib/unknown-rule.ts': [
        '// semantic-lint-allow: nonexistent-rule — typo in rule name',
        'export const ok = 1',
      ].join('\n'),
      'lib/trivial-reason.ts': [
        '// semantic-lint-allow: no-mode-flags — ...',
        'export const isHostedMode = true',
      ].join('\n'),
    },
    dir => {
      const spoof = runSemanticLint({ root: path.join(dir, 'lib', 'template-spoof.ts') })
      assert.equal(spoof.totalFindings, 1)
      assert.equal(spoof.findings[0].rule, 'no-mode-flags')
      assert.ok(spoof.findings[0].message.includes('Mode flag "isHostedMode"'))

      const afterTemplate = runSemanticLint({ root: path.join(dir, 'lib', 'after-template.ts') })
      assert.equal(afterTemplate.totalFindings, 0)

      const unknownRule = runSemanticLint({ root: path.join(dir, 'lib', 'unknown-rule.ts') })
      assert.equal(unknownRule.totalFindings, 1)
      assert.ok(unknownRule.findings[0].message.includes('Unknown rule "nonexistent-rule"'))

      const trivial = runSemanticLint({ root: path.join(dir, 'lib', 'trivial-reason.ts') })
      assert.equal(trivial.totalFindings, 2)
      assert.ok(trivial.findings.some(f => f.message.includes('Bare or trivial semantic-lint-allow directive')))
      assert.ok(trivial.findings.some(f => f.message.includes('Mode flag "isHostedMode"')))
    },
  )
})

test('standalone counter-examples prove 100% prefilter recall and describe-scope coverage for every rule', () => {
  const cases = [
    {
      label: 'unquoted provider lookup object',
      rule: 'no-provider-or-plan-special-casing',
      file: 'lib/unquoted-provider.ts',
      code: [
        'const PROVIDER_TIMEOUT_MS: Record<string, number> = { openai: 30_000, anthropic: 45_000 }',
        'export const getTimeout = (provider: string) => PROVIDER_TIMEOUT_MS[provider] ?? 10_000',
      ].join('\n'),
    },
    {
      label: 'unquoted plan-tier lookup object',
      rule: 'no-provider-or-plan-special-casing',
      file: 'lib/unquoted-tier.ts',
      code: [
        'const TIER_CONCURRENCY: Record<string, number> = { free: 4, pro: 32, enterprise: 128 }',
        'export const getConcurrency = (workspaceTier: string) => TIER_CONCURRENCY[workspaceTier] ?? 1',
      ].join('\n'),
    },
    {
      label: 'defaultTrialDays and PascalCase trial durations',
      rule: 'no-hardcoded-business-policy',
      file: 'lib/default-trial.ts',
      code: 'export const defaultTrialDays = 14\nexport const defaultGracePeriodDays = 7\n',
    },
    {
      label: 'no-mode-flags with inline comment in else-if and COMMUNITY_MODE',
      rule: 'no-mode-flags',
      file: 'lib/commented-mode.ts',
      code: [
        'export const COMMUNITY_MODE = true',
        'export function route(mode: string) {',
        "  if (mode === 'cloud') return 1",
        "  else /* comment */ if (mode === 'community') return 2",
        '  return 0',
        '}',
      ].join('\n'),
    },
    {
      label: 'leading-keyword stub variable (const expectedValue = 2000)',
      rule: 'no-constant-stub-tests',
      file: 'lib/leading-var.test.ts',
      code: [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('tautology', () => { const expectedValue = 2000; assert.equal(expectedValue, 2000) })",
      ].join('\n'),
    },
    {
      label: 'leading-keyword stub function (function mockData)',
      rule: 'no-constant-stub-tests',
      file: 'lib/leading-fn.test.ts',
      code: [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        'function mockData() { return 42 }',
        "test('tautology', () => { assert.equal(mockData(), 42) })",
      ].join('\n'),
    },
    {
      label: 'describe-scoped constant-stub test',
      rule: 'no-constant-stub-tests',
      file: 'lib/describe-stub.test.ts',
      code: [
        "describe('billing', () => {",
        '  const MOCK_PRO_PRICE = 2000',
        "  it('checks price', () => { expect(MOCK_PRO_PRICE).toBe(2000) })",
        '})',
      ].join('\n'),
    },
    {
      label: 'bare tainted model literal in assertion',
      rule: 'no-constant-stub-tests',
      file: 'lib/bare-literal.test.ts',
      code: [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "const x = 'claude-sonnet-4.5'",
        "test('tautology', () => { assert.equal(x, 'claude-sonnet-4.5') })",
      ].join('\n'),
    },
  ]

  for (const tc of cases) {
    const ruleObj = RULES.find(r => r.name === tc.rule)
    assert.ok(ruleObj, `missing rule ${tc.rule}`)
    assert.equal(
      ruleObj.mightMatch(tc.code),
      true,
      `prefilter mightMatch() must return true for standalone case: ${tc.label}`,
    )
    withTempWorkspace({ [tc.file]: tc.code }, dir => {
      const report = runSemanticLint({ root: dir, rules: [tc.rule] })
      assert.ok(
        report.totalFindings >= 1,
        `expected >= 1 finding for standalone case "${tc.label}", got 0`,
      )
    })
  }
})


test('no-direct-tenant-sql negative probes catch comment insertion, indirect names, spec builders, new files, and count-preserving replacement', () => {
  withTempWorkspace(
    {
      'lib/comment-probe.ts': "export const q = 'select * from /* hidden */ agent_runs'\n",
      'lib/indirect-probe.ts': [
        "const table = 'agent' + '_runs'",
        "export const q = 'select * from ' + table",
      ].join('\n'),
      'lib/spec-probe.ts': [
        "const table = 'agent_runs'",
        "const spec = { select: 'id', from: table, where: 'true', order: ['id'] }",
        "export const q = `SELECT ${'${spec.select}'} FROM ${'${spec.from}'}`",
      ].join('\n'),
      'lib/new-file-probe.ts': "export const q = 'UPDATE chat_attachments SET state = $1'\n",
    },
    dir => {
      for (const file of ['lib/comment-probe.ts', 'lib/indirect-probe.ts', 'lib/spec-probe.ts', 'lib/new-file-probe.ts']) {
        const report = runSemanticLint({ root: path.join(dir, file), rules: ['no-direct-tenant-sql'], mode: 'error' })
        assert.ok(report.totalFindings >= 1, `${file} must fail closed`)
        assert.equal(report.findings[0].rule, 'no-direct-tenant-sql')
      }
      fs.writeFileSync(path.join(dir, 'lib/rpc-contract-probe.ts'), "import * as issues from '@/app/actions/issues'\nexport * as bots from '@/app/actions/bots'\nexport const schemas = { 'issues.getIssue': true, 'artifacts.getArtifactText': true, 'bots.pollBots': true }\n")
      const contract = runSemanticLint({ root: path.join(dir, 'lib/rpc-contract-probe.ts'), rules: ['no-direct-tenant-sql'], mode: 'error' })
      assert.equal(contract.totalFindings, 0, 'module paths and RPC wire names cannot be SQL expressions')

      fs.writeFileSync(path.join(dir, 'lib/builder-argument-probe.ts'), "declare function owner(table: string): string\nexport const clause = owner('agent_runs')\n")
      const builderArgument = runSemanticLint({ root: path.join(dir, 'lib/builder-argument-probe.ts'), rules: ['no-direct-tenant-sql'], mode: 'error' })
      assert.ok(builderArgument.totalFindings >= 1, 'a bare tenant table passed to a SQL builder must fail closed')

      fs.writeFileSync(path.join(dir, 'lib/aliased-table-probe.ts'), "export const spec = { select: 'i.id', from: 'issues i', where: 'true', order: ['i.id'] }\n")
      const aliasedTable = runSemanticLint({ root: path.join(dir, 'lib/aliased-table-probe.ts'), rules: ['no-direct-tenant-sql'], mode: 'error' })
      assert.ok(aliasedTable.totalFindings >= 1, 'an aliased tenant table fragment must remain fingerprinted')

      const spec = runSemanticLint({ root: path.join(dir, 'lib/spec-probe.ts'), rules: ['no-direct-tenant-sql'], mode: 'error' })
      assert.ok(spec.findings.some(f => f.message.includes('Dynamic select/from/where/order')))

      // A same-count replacement is not a count-preserving no-op: the baseline is a
      // multiset of normalized SQL fingerprints, so one unrecognized statement in a
      // baselined file must still fail even when the total occurrence count is one.
      const baseline = JSON.parse(fs.readFileSync(path.join(HERE, 'tenant-sql-baseline.json'), 'utf8'))
      const [baselinedFile, entry] = Object.entries(baseline).find(([, value]) => Object.keys(value?.fingerprints ?? {}).length > 0)
      const replacementSource = "export const q = 'select id from artifacts where id = $1'\n"
      const sf = ts.createSourceFile(baselinedFile, replacementSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const replacementMessages = []
      noDirectTenantSqlRule.check({
        filePath: baselinedFile,
        relPath: baselinedFile,
        source: replacementSource,
        ts,
        getSourceFile: () => sf,
        report: (node, message) => replacementMessages.push(message),
      })
      assert.ok(Object.keys(entry.fingerprints).length > 0)
      assert.ok(replacementMessages.some(message => message.includes('same-count SQL replacement is not permitted')))
    },
  )
})

test('no-direct-tenant-sql distinguishes SQL sinks and grammar from non-SQL literals, dynamic imports, Drizzle schemas, and non-prod paths', () => {
  assert.equal(noDirectTenantSqlRule.matchesFile('lib/tenant-data/export-readers.ts'), false)
  assert.equal(noDirectTenantSqlRule.matchesFile('lib/db/schema.ts'), true)
  assert.equal(noDirectTenantSqlRule.matchesFile('lib/db/schema/runs.ts'), true)

  // Positive probes: real SQL statements, fragments, SQL sinks, spoofed pgTable, and raw SQL in schema modules MUST fail closed.
  const mustFlagFiles = {
    'lib/sql-sink-query.ts': "declare const pool: { query(q: string): Promise<void> }\nexport const run = () => pool.query('List issues')\n",
    'lib/sql-sink-query-obj.ts': "declare const client: { query(cfg: { text: string }): Promise<void> }\nexport const run = () => client.query({ text: 'List bots' })\n",
    'lib/sql-sink-tagged.ts': "declare function sql(s: TemplateStringsArray): string\nexport const q = sql`SELECT id FROM agent_runs`\n",
    'lib/sql-sink-raw.ts': "declare const sql: { raw(s: string): string }\nexport const q = sql.raw('/api/issues')\n",
    'lib/sql-sink-execute.ts': "declare const db: { execute(q: string): Promise<void> }\nexport const run = () => db.execute('artifacts')\n",
    'lib/sql-sink-pgstatement.ts': "declare function pgStatement(q: string): string\nexport const q = pgStatement('issues')\n",
    'lib/sql-sink-bracket-query.ts': "declare const pool: Record<string, (q: string) => Promise<void>>\nexport const run = () => pool['query']('List issues')\n",
    'lib/sql-sink-bracket-raw.ts': "declare const sql: Record<string, (q: string) => string>\nexport const q = sql['raw']('/api/issues')\n",
    'lib/sql-sink-bracket-tag.ts': "declare const tx: Record<string, (s: TemplateStringsArray) => string>\nexport const q = tx['sql']`/api/issues`\n",
    'lib/sql-fragment-from.ts': "export const frag = 'FROM agent_runs WHERE status = $1'\n",
    'lib/sql-fragment-comma-join.ts': "export const frag = 'FROM workspace_members, issues'\n",
    'lib/sql-fragment-comma-join-3.ts': "export const frag = 'FROM a, b, issues'\n",
    'lib/sql-fragment-qualified-col.ts': "export const frag = 'issues.id = $1'\n",
    'lib/sql-fragment-quoted-col.ts': 'export const frag = \'AND "issues"."userId" = $1\'\n',
    'lib/sql-fragment-rhs-col.ts': "export const frag = 'AND $1 = issues.id'\n",
    'lib/sql-fragment-on-col.ts': "export const frag = 'ON r.issue_id = issues.id'\n",
    'lib/sql-fragment-not-in.ts': "export const frag = 'AND issues.status NOT IN ($1)'\n",
    'lib/sql-fragment-between.ts': "export const frag = 'AND issues.created_at BETWEEN $1 AND $2'\n",
    'lib/sql-fragment-select-list.ts': "export const frag = 'issues.id, issues.status'\n",
    'lib/sql-fragment-coalesce.ts': "export const frag = \"coalesce(issues.title, '')\"\n",
    'lib/sql-fragment-table-clause.ts': "export const frag = 'TABLE issues'\n",
    'lib/sql-fragment-using-clause.ts': "export const frag = 'USING issues'\n",
    'lib/sql-fragment-only-clause.ts': "export const frag = 'ONLY issues'\n",
    'lib/sql-fragment-copy-quoted.ts': 'export const frag = \'COPY "issues" TO STDOUT\'\n',
    'lib/sql-fragment-vacuum-quoted.ts': 'export const frag = \'VACUUM "issues"\'\n',
    'lib/sql-fragment-analyze-quoted.ts': 'export const frag = \'ANALYZE "agent_runs"\'\n',
    'lib/sql-fragment-explain-paren.ts': "export const frag = 'EXPLAIN (ANALYZE) TABLE issues'\n",
    'lib/sql-fragment-with-cte.ts': "export const frag = 'WITH c AS ( TABLE issues )'\n",
    'lib/sql-fragment-cast.ts': "export const frag = 'issues::text'\n",
    'lib/sql-fragment-public-schema.ts': "export const frag = 'public.issues'\n",
    'lib/sql-fragment-ddl.ts': "export const frag = 'ALTER TABLE agent_runs ADD COLUMN x int'\n",
    'lib/sql-fragment-lock.ts': "export const frag = 'LOCK TABLE bots IN SHARE MODE'\n",
    'lib/sql-fragment-partial-concat.ts': "declare const dynamicWhere: string\nexport const q = 'SELECT * FROM ' + 'agent' + '_runs' + dynamicWhere\n",
    'lib/sql-quoted-key-probe.ts': "export const map = { 'SELECT * FROM issues': true }\n",
    'lib/sql-aliased-key-probe.ts': "export const map = { 'issues i': 1 }\n",
    'lib/sql-public-key-probe.ts': "export const map = { 'public.issues': 1 }\n",
    'lib/sql-spoofed-pgtable.ts': "declare function pgTable(name: string, cols: object): string\nexport const fake = pgTable('agent_runs', {})\n",
    'lib/sql-pgtable-in-sink.ts': [
      "import { pgTable } from 'drizzle-orm/pg-core'",
      'declare const pool: { query(q: unknown): Promise<void> }',
      "export const leak = () => pool.query(pgTable('issues', {}))",
    ].join('\n'),
    'lib/sql-pgtable-shadow-const.ts': [
      "import { pgTable } from 'drizzle-orm/pg-core'",
      'declare function raw(name: string, target: unknown): unknown',
      'export function leak(pool: unknown) {',
      '  const pgTable = raw',
      "  return pgTable('issues', pool)",
      '}',
    ].join('\n'),
    'lib/sql-pgtable-shadow-param.ts': [
      "import { pgTable } from 'drizzle-orm/pg-core'",
      "export const leak = ({ pgTable }: { pgTable: (t: string, x: object) => unknown }) => pgTable('issues', {})",
    ].join('\n'),
    'lib/sql-pgtable-shadow-var.ts': [
      "import { pgTable } from 'drizzle-orm/pg-core'",
      'declare function raw(name: string, target: unknown): unknown',
      'export function leak(cond: boolean) {',
      "  const out = pgTable('issues', {})",
      '  if (cond) { var pgTable = raw }',
      '  return out',
      '}',
    ].join('\n'),
    'lib/sql-pgtable-shadow-catch.ts': [
      "import { pgTable } from 'drizzle-orm/pg-core'",
      'export function leak() {',
      "  try { throw new Error() } catch (pgTable: any) { return pgTable('issues', {}) }",
      '}',
    ].join('\n'),
    'lib/db/schema/evil.ts': [
      "import { pgTable, uuid } from 'drizzle-orm/pg-core'",
      "export const agentRuns = pgTable('agent_runs', { id: uuid('id').primaryKey() })",
      "export const rawLeak = 'SELECT id FROM agent_runs WHERE id = $1'",
    ].join('\n'),
  }

  withTempWorkspace(mustFlagFiles, dir => {
    for (const relFile of Object.keys(mustFlagFiles)) {
      const report = runSemanticLint({ root: path.join(dir, relFile), rules: ['no-direct-tenant-sql'], mode: 'error' })
      assert.ok(report.totalFindings >= 1, `expected >= 1 finding for ${relFile}, got 0`)
    }
  })

  // Negative probes: structured non-SQL tokens, dynamic imports, prose outside SQL sinks, Drizzle pgTable schemas, and non-prod test paths MUST pass.
  const mustPassFiles = {
    'lib/routes-and-scopes.ts': [
      "export const routes = ['/api/bots/[botId]/instructions', '/api/v1/bots/{botId}/messages', '/actions/issues/poll', '/search/issues?']",
      "export const scopes = ['artifacts:read', 'bots:read', 'bots:write']",
      "export const ids = ['workspace-bots', 'mikka-artifacts', 'all-issues', 'x-mikka-skill-artifacts']",
      "export type Area = 'artifacts' | 'all-issues' | 'chat_attachments'",
      "export const handlers = { 'workspace-bots': () => 1, 'issues': 'write', '/api/v1/bots/{botId}/messages': true, 'bots:read': true, 'issues.getIssue': true }",
      "export const check = (event: string, err: unknown) => {",
      "  if (err && typeof err === 'object' && 'issues' in err) return true",
      "  if (event === 'issues') return true",
      "  switch (event) { case 'issues': return true; default: return false }",
      '}',
      "export const dynamicImport = () => Promise.all([import('@/lib/artifacts/store'), import('./thread-bots')])",
      'export const tool = {',
      "  title: 'List issues',",
      "  description: 'List the person\\'s Mikka issues, most recently updated first.',",
      '}',
      "export const err = new Error('transferBots needs explicit bots for a null owner')",
    ].join('\n'),
    'lib/db/schema.ts': [
      "import { pgTable, uuid } from 'drizzle-orm/pg-core'",
      "export const agentRuns = pgTable('agent_runs', { id: uuid('id').primaryKey() })",
      "export const issues = pgTable('issues', { id: uuid('id').primaryKey() })",
    ].join('\n'),
    'lib/db/schema/runs.ts': [
      "import { pgTable as defineTable, uuid } from 'drizzle-orm/pg-core'",
      "export const agentRuns = defineTable('agent_runs', { id: uuid('id').primaryKey() })",
    ].join('\n'),
    'lib/tenant-data/export-readers.ts': "export const q = 'SELECT id FROM agent_runs WHERE id = $1'\n",
    'tests/helpers/fixture.ts': "export const q = 'SELECT id FROM agent_runs'\n",
    'apps/desktop/test/fixture.mjs': "export const q = 'SELECT id FROM bots'\n",
    'packages/daemon/test/fixture.ts': "export const q = 'SELECT id FROM issues'\n",
    'lib/feature.spec.ts': "export const q = 'SELECT id FROM artifacts'\n",
    'lib/feature.integration.ts': "export const q = 'SELECT id FROM run_messages'\n",
    'lib/feature.db-cases.ts': "export const q = 'SELECT id FROM chat_attachments'\n",
  }

  withTempWorkspace(mustPassFiles, dir => {
    const report = runSemanticLint({ root: dir, rules: ['no-direct-tenant-sql'], mode: 'error' })
    assert.equal(
      report.totalFindings,
      0,
      `expected 0 findings for non-SQL/schema/test probes, got:\n${JSON.stringify(report.findings, null, 2)}`,
    )
  })
})

test('per-rule allowlists, excluded directories, TSX files, and mixed unit/stub tests behave accurately', () => {
  withTempWorkspace(
    {
      // Allowlisted domain boundaries should produce 0 findings
      'lib/billing/catalog.ts': [
        'export const PLAN_PRICE_MONTHLY_CENTS = 2000',
        "export const check = (tier: string) => tier === 'pro'",
      ].join('\n'),
      'lib/edition.ts': [
        'export const isCloudMode = false',
        "export const pick = (mode: string) => { switch (mode) { case 'cloud': return 1; case 'community': return 2; default: return 0 } }",
      ].join('\n'),
      'lib/model-gateway/upstream.ts': "export const isOpenAi = (provider: string) => provider === 'openai'\n",

      // Excluded build/fixture directories must never be scanned
      'node_modules/pkg/index.js': 'export const TRIAL_DAYS = 14\n',
      'packages/daemon/.retained-build-A3bX87/main.js': 'export const isHostedMode = true\n',
      'packages/daemon/.retained-package-test-9n5abx/index.mjs': 'export const isCloudMode = true\n',
      'dist/bundle.js': 'export const isHostedMode = true\n',
      '.output/server.mjs': "export const x = (provider) => provider === 'openai'\n",
      'apps/api/generated/routes.ts': 'export const FREE_PLAN_LIMIT = 5\n',
      '.hosted-ui/panel.tsx': 'export const isCloudMode = true\n',
      'scripts/semantic-lint/fixtures/sample.ts': 'export const DISCOUNT_PERCENT = 50\n',

      // TSX component outside allowlist SHOULD be caught when scanning an alternate root
      'lib/ui/widget.tsx': [
        'export function Banner(props: { isHostedMode: boolean }) {',
        '  return props.isHostedMode ? <div>Cloud</div> : <div>Self</div>',
        '}',
      ].join('\n'),

      // Mixed test file: one real test calling imported module + one tautological stub test
      'lib/mixed.test.ts': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { computeRealLimit } from './real-module'",
        '',
        'const MOCK_PRO_LIMIT = 32',
        '',
        "test('real test exercises imported module', () => {",
        "  assert.equal(computeRealLimit('pro'), MOCK_PRO_LIMIT)",
        '})',
        '',
        "test('bogus stub test asserts local constant without calling real module', () => {",
        '  assert.equal(MOCK_PRO_LIMIT, 32)',
        '})',
      ].join('\n'),
    },
    dir => {
      const report = runSemanticLint({ root: dir })
      assert.equal(report.totalFindings, 2)
      assert.deepEqual(
        report.findings.map(f => ({ rule: f.rule, file: f.file })),
        [
          { rule: 'no-constant-stub-tests', file: 'lib/mixed.test.ts' },
          { rule: 'no-mode-flags', file: 'lib/ui/widget.tsx' },
        ],
      )
      assert.equal(report.findings[0].line, 12)
    },
  )
})

test('focused repo scans preserve allowlists, missing --root fails closed, and large piped JSON drains completely', () => {
  // Focused single-file and directory scans inside REPO_ROOT preserve canonical allowlists
  for (const relTarget of [
    'lib/governance/policy.ts',
    'lib/billing/catalog.ts',
    'packages/protocol/src/subscription.ts',
    'apps/desktop/src/main/bundled-auth.ts',
  ]) {
    const report = runSemanticLint({ root: path.join(REPO_ROOT, relTarget), mode: 'error' })
    assert.equal(report.totalFindings, 0, `expected 0 findings on focused scan of ${relTarget}`)
  }

  const libDirReport = runSemanticLint({
    root: path.join(REPO_ROOT, 'lib/governance'),
    rules: ['no-provider-or-plan-special-casing'],
    mode: 'error',
  })
  assert.equal(libDirReport.totalFindings, 0)

  // Missing explicit --root must throw (and exit 2 from CLI), never silently pass with 0 findings
  const missingTarget = path.join(REPO_ROOT, 'lib/does-not-exist-semantic-lint-target.ts')
  assert.throws(
    () => runSemanticLint({ root: missingTarget }),
    /Failed to stat target/,
  )
  const missingCli = runCli(['--root', missingTarget])
  assert.equal(missingCli.status, 2)
  assert.match(missingCli.stderr, /Failed to stat target/)

  // Empty --root= must also fail closed with exit 2 (never resolve to cwd)
  const emptyRootEq = runCli(['--root='])
  assert.equal(emptyRootEq.status, 2)
  assert.match(emptyRootEq.stderr, /--root requires a directory path/)

  // Large piped JSON output (>64KB) must drain completely and remain valid JSON in both warn and error modes
  const manyViolations = {}
  for (let i = 0; i < 160; i += 1) {
    manyViolations[`lib/batch_${String(i).padStart(3, '0')}.ts`] = [
      `export const TRIAL_DAYS = ${14 + (i % 7)}`,
      `export const MONTHLY_PRICE = ${2000 + i}`,
      `export const isHostedMode = ${i % 2 === 0}`,
    ].join('\n')
  }
  withTempWorkspace(manyViolations, dir => {
    for (const [mode, expectedStatus] of [['warn', 0], ['error', 1]]) {
      const piped = spawnSync(
        process.execPath,
        [CLI_PATH, `--mode=${mode}`, '--json', '--root', dir],
        { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      )
      assert.equal(piped.error, undefined)
      assert.equal(piped.status, expectedStatus)
      assert.ok(piped.stdout.length > 65_536, `expected >64KB JSON output, got ${piped.stdout.length}`)
      const parsed = JSON.parse(piped.stdout)
      assert.equal(parsed.totalFindings, 480)
      assert.equal(parsed.findings.length, 480)
    }
  })
})

test('lexical shadowing, extracted mixed arrays, bare price names, beforeEach hooks, and mock housekeeping behave accurately', () => {
  withTempWorkspace(
    {
      // Shadowing parameters, block locals, namespace/static blocks, and bare var redeclaration
      'lib/shadowing.ts': [
        'const cfg: Record<string, number> = { openai: 5000, anthropic: 8000 }',
        "const targets = ['openai', 'internal']",
        "const tiers = new Set(['pro', 'enterprise'])",
        'export function readFromParam(cfg: Record<string, number>, provider: string) {',
        '  return cfg[provider] ?? 1000',
        '}',
        'export function checkBlockLocal(provider: string, tier: string, dynamicList: string[], dynamicSet: Set<string>) {',
        '  const targets = dynamicList',
        '  const tiers = dynamicSet',
        '  return targets.includes(provider) || tiers.has(tier)',
        '}',
        'export function unshadowed(provider: string) {',
        '  return cfg[provider]',
        '}',
        'export namespace Isolated {',
        '  var nsCfg = { openai: 1, anthropic: 2 }',
        '  export const count = Object.keys(nsCfg).length',
        '}',
        'declare const nsCfg: Record<string, number>',
        'export function readOuterNsCfg(provider: string) {',
        '  return nsCfg[provider]',
        '}',
        'declare const provider: string',
        'declare function getDynamic(): Record<string, number>',
        'export class StaticHolder {',
        '  static {',
        '    var cfg = getDynamic()',
        '    void cfg[provider]',
        '  }',
        '}',
        'export function bareVarRedecl(provider: string) {',
        "  var mixed = ['openai', 'internal']",
        '  var mixed',
        '  return mixed.includes(provider)',
        '}',
      ].join('\n'),

      // Paired inline and extracted mixed arrays must both flag for providers and plans
      'lib/mixed-arrays.ts': [
        "const extractedProviders = ['openai', 'internal']",
        "const extractedPlans = ['pro', 'custom']",
        'export function check(provider: string, tier: string) {',
        "  const a = ['openai', 'internal'].includes(provider)",
        '  const b = extractedProviders.includes(provider)',
        "  const c = ['pro', 'custom'].includes(tier)",
        '  const d = extractedPlans.includes(tier)',
        '  return a || b || c || d',
        '}',
      ].join('\n'),

      // Bare unsuffixed pricing names (both string and numeric) must flag
      'lib/bare-pricing.ts': [
        "export const card = { monthlyPrice: '$20/mo', annualPrice: 200 }",
        'export const MONTHLY_PRICE = 2000',
        "export const ANNUAL_PRICE = '$192/yr'",
      ].join('\n'),

      // Mutable binding populated in beforeEach, callback fixture params, and nested loop/block shadowing
      'lib/hook-populated.test.ts': [
        "import test, { beforeEach } from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { getLimit, getLimits } from './real-limits'",
        'const limit = 14',
        'let resolved = 0',
        'let limits: number[] = []',
        'beforeEach(() => { resolved = getLimit(); limits = getLimits() })',
        "test('reads hook-populated limit', () => { assert.equal(resolved, 14) })",
        "test('fixture param shadows outer const', ({ limit }: { limit: number }) => { assert.equal(limit, 14) })",
        "test('for-of variable shadows outer const', () => {",
        '  for (const limit of limits) { assert.equal(limit, 14) }',
        '})',
        "test('nested block non-static const shadows outer const', () => {",
        '  if (limits.length > 0) { const limit = limits[0]; assert.equal(limit, 14) }',
        '})',
      ].join('\n'),

      // Nested block tautology inside if (true) SHOULD be flagged
      'lib/nested-tautology.test.ts': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('nested block tautology', () => {",
        '  if (true) { const limit = 14; assert.equal(limit, 14) }',
        '})',
      ].join('\n'),

      // mock.restoreAll() and t.mock.restoreAll() must NOT mask tautological tests,
      // while mock.method(realService, ...) DOES count as exercising real code
      'lib/mock-housekeeping.test.ts': [
        "import test, { mock } from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { realService } from './real-service'",
        "test('top-level mock cleanup does not hide tautology', () => {",
        '  mock.restoreAll()',
        '  const limit = 14',
        '  assert.equal(limit, 14)',
        '})',
        "test('context mock cleanup does not hide tautology', (t) => {",
        '  t.mock.restoreAll()',
        '  const limit = 14',
        '  assert.equal(limit, 14)',
        '})',
        "test('mocking real service exercises production binding', () => {",
        "  mock.method(realService, 'run', () => 14)",
        '  const limit = 14',
        '  assert.equal(limit, 14)',
        '})',
      ].join('\n'),
    },
    dir => {
      const report = runSemanticLint({ root: dir })
      const byFile = new Map()
      for (const f of report.findings) {
        byFile.set(f.file, (byFile.get(f.file) ?? []).concat(f))
      }

      // Shadowing: only unshadowed cfg[provider] (line 13) and bare-var-redecl mixed.includes(provider) (line 34)
      const shadowFindings = byFile.get('lib/shadowing.ts') ?? []
      assert.deepEqual(shadowFindings.map(f => f.line), [13, 34])

      // Mixed arrays: all 4 (inline + extracted for providers and plans) must flag
      const mixedFindings = byFile.get('lib/mixed-arrays.ts') ?? []
      assert.equal(mixedFindings.length, 4)

      // Bare pricing: all 4 bare pricing bindings must flag
      const barePriceFindings = byFile.get('lib/bare-pricing.ts') ?? []
      assert.equal(barePriceFindings.length, 4)

      // Hook-populated, fixture-param shadowed, loop-shadowed, and block-shadowed tests: 0 findings
      assert.equal(byFile.get('lib/hook-populated.test.ts'), undefined)

      // Nested block tautology: 1 finding on line 4
      const nestedTautology = byFile.get('lib/nested-tautology.test.ts') ?? []
      assert.deepEqual(nestedTautology.map(f => f.line), [4])

      // Mock housekeeping: 2 findings (mock.restoreAll and t.mock.restoreAll), NOT mock.method(realService)
      const mockFindings = byFile.get('lib/mock-housekeeping.test.ts') ?? []
      assert.equal(mockFindings.length, 2)
      assert.deepEqual(mockFindings.map(f => f.line), [7, 12])
    },
  )
})

test('real Mikka repository passes semantic-lint with zero findings', () => {
  const report = runSemanticLint({ root: REPO_ROOT, mode: 'error' })
  assert.ok(report.filesScanned > 4000, `expected > 4000 files scanned, got ${report.filesScanned}`)
  assert.equal(
    report.totalFindings,
    0,
    `Expected 0 findings on real repository, found ${report.totalFindings}:\n${JSON.stringify(report.findings, null, 2)}`,
  )
  assert.deepEqual(report.byRule, {
    'no-hardcoded-business-policy': 0,
    'no-mode-flags': 0,
    'no-provider-or-plan-special-casing': 0,
    'no-constant-stub-tests': 0,
    'no-direct-tenant-sql': 0,
  })
})
