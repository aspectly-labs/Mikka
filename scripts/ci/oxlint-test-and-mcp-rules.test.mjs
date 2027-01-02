import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const OXLINT_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'oxlint')
const PLUGIN_PATH = path.join(REPO_ROOT, 'scripts', 'oxlint-plugin-mikka.mjs')

function runRuleOnSnippet(ruleName, relativeFilePath, code) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mikka-oxlint-rule-'))
  try {
    const targetFile = path.join(dir, relativeFilePath)
    mkdirSync(path.dirname(targetFile), { recursive: true })
    writeFileSync(targetFile, code, 'utf8')
    const configPath = path.join(dir, '.oxlintrc.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        jsPlugins: [PLUGIN_PATH],
        rules: {
          [`mikka/${ruleName}`]: ['error', { rootDir: dir }],
        },
      }),
      'utf8',
    )
    let stdout = ''
    let exitCode = 0
    try {
      stdout = execFileSync(OXLINT_BIN, ['--config', configPath, '--format=json', targetFile], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      exitCode = error.status ?? 1
      stdout = error.stdout ?? ''
    }
    const parsed = stdout.trim() ? JSON.parse(stdout) : { diagnostics: [] }
    return {
      exitCode,
      diagnostics: (parsed.diagnostics ?? []).filter(d => d.code === `mikka(${ruleName})`),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('mikka/no-test-timeout-or-unreasoned-skip rejects .only, unreasoned .skip, and unreasoned oversized timeouts', () => {
  const bad = runRuleOnSnippet(
    'no-test-timeout-or-unreasoned-skip',
    'lib/sample.test.ts',
    `
import test from 'node:test'
test.only('focused', () => {})
it.only('focused it', () => {})
describe.only('focused suite', () => {})
test.skip('unconditional without reason', () => {})
test('opts skip true without reason', { skip: true }, () => {})
test('context skip empty', t => {
  t.skip()
  t.skip('   ')
})
test.skip(true, '')
test('slow without reason', { timeout: 120_000 }, () => {})
it('vitest slow without reason', () => {}, 90_000)
test.setTimeout(120_000)
/* */
test.setTimeout(120_000)
vi.setConfig({ testTimeout: 120_000 })
`,
  )
  assert.equal(bad.exitCode, 1)
  assert.equal(bad.diagnostics.length, 13, bad.diagnostics.map(d => d.message).join('\n'))
})

test('mikka/no-test-timeout-or-unreasoned-skip allows reasoned skips, bounded timeouts, and non-test files', () => {
  const good = runRuleOnSnippet(
    'no-test-timeout-or-unreasoned-skip',
    'lib/sample.test.ts',
    `
import test from 'node:test'
// Waiting for upstream fixture server migration (#3484)
test.skip('unconditional with justification', () => {})
test('context skip with reason', t => {
  t.skip('Postgres fixture not configured')
})
test.skip(process.env.CI !== 'true', 'CI only')
test('normal timeout', { timeout: 30_000 }, () => {})
// Full PG17 schema bootstrap requires >60s on cold runners
test('slow with justification', { timeout: 120_000 }, () => {})
// 5 widths × sidebar states exceed default timeout
test.setTimeout(120_000)
test.setTimeout(120_000) // End-to-end container startup
`,
  )
  assert.equal(good.exitCode, 0)
  assert.equal(good.diagnostics.length, 0)

  const nonTest = runRuleOnSnippet(
    'no-test-timeout-or-unreasoned-skip',
    'lib/sample.ts',
    `test.only('not a test file', () => {})\n`,
  )
  assert.equal(nonTest.exitCode, 0)
  assert.equal(nonTest.diagnostics.length, 0)

  assert.equal(
    existsSync(path.join(REPO_ROOT, 'scripts', 'test-timeout-baseline.json')),
    false,
    'scripts/test-timeout-baseline.json must remain deleted; mikka/no-test-timeout-or-unreasoned-skip enforces strict zero',
  )
})

test('mikka/no-raw-mcp-registration rejects raw MCP server/tool registration outside canonical entrypoints', () => {
  const bad = runRuleOnSnippet(
    'no-raw-mcp-registration',
    'lib/rogue-mcp.ts',
    `
import { Server as RawMcpServer } from '@modelcontextprotocol/sdk/server/index.js'
const a = new McpServer({ name: 'rogue', version: '1.0.0' })
const b = new RawMcpServer({ name: 'rogue', version: '1.0.0' })
const h = createMcpHandler(server => {
  server.registerTool('rogue_tool', {}, async () => ({ content: [] }))
})
`,
  )
  assert.equal(bad.exitCode, 1)
  assert.equal(bad.diagnostics.length, 4, bad.diagnostics.map(d => d.message).join('\n'))
})

test('mikka/no-raw-mcp-registration allows canonical MCP entrypoints and test files', () => {
  const canonical = runRuleOnSnippet(
    'no-raw-mcp-registration',
    'app/api/mcp/route.ts',
    `
const h = createMcpHandler(server => {
  server.registerTool('canonical_tool', {}, async () => ({ content: [] }))
})
`,
  )
  assert.equal(canonical.exitCode, 0)
  assert.equal(canonical.diagnostics.length, 0)

  const inTest = runRuleOnSnippet(
    'no-raw-mcp-registration',
    'lib/mcp/custom.test.ts',
    `
const server = new McpServer({ name: 'test', version: '1.0.0' })
server.registerTool('test_tool', {}, async () => ({ content: [] }))
`,
  )
  assert.equal(inTest.exitCode, 0)
  assert.equal(inTest.diagnostics.length, 0)
})
