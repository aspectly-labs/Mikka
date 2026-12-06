import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

const EXTERNAL_LLM_HOSTS = '(?:api\\.openai\\.com|api\\.anthropic\\.com|generativelanguage\\.googleapis\\.com|openrouter\\.ai|api\\.x\\.ai|api\\.groq\\.com|api\\.deepseek\\.com)'

const CI_WORKFLOWS = [
  '.github/workflows/ui-policy.yml',
  '.github/workflows/ci-merge-candidate.yml',
  '.github/workflows/desktop.yml',
  '.github/workflows/nightly-journey.yml',
  '.github/workflows/analytics-ssr.yml',
  '.github/workflows/workspace-governance-acceptance.yml',
]

const LIVE_LLM_CALL_RULES = [
  {
    id: 'no-live-llm-http-call',
    regex: new RegExp(`\\b(?:fetch|https\\.request|http\\.request|axios\\.(?:get|post|request))\\s*\\(\\s*['"\`]https?://${EXTERNAL_LLM_HOSTS}\\b`, 'i'),
    message: 'Tests and CI must never call live external LLM provider endpoints; mock only the local LiteLLM HTTP boundary (ADR 2026-11-20-1855)',
  },
  {
    id: 'no-live-llm-curl-call',
    regex: new RegExp(`\\bcurl\\b[^\\n]*https?://${EXTERNAL_LLM_HOSTS}\\b`, 'i'),
    message: 'CI workflows must never curl live external LLM provider endpoints (ADR 2026-11-20-1855)',
  },
]

const WORKFLOW_SECRET_RULE = {
  id: 'no-live-llm-provider-secret-in-ci',
  regex: /secrets\.(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY|XAI_API_KEY|DEEPSEEK_API_KEY)\b/,
  message: 'CI and nightly workflows must not inject live external LLM provider API key secrets (ADR 2026-11-20-1855)',
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

function findScriptedModelViolations(files, { checkWorkflowSecrets = false } = {}) {
  const violations = []
  const rules = checkWorkflowSecrets ? [...LIVE_LLM_CALL_RULES, WORKFLOW_SECRET_RULE] : LIVE_LLM_CALL_RULES
  for (const [filePath, rawSource] of Object.entries(files)) {
    const body = filePath.endsWith('.yml') || filePath.endsWith('.yaml')
      ? rawSource.replace(/^\s*#.*$/gm, '')
      : stripComments(rawSource)
    for (const rule of rules) {
      if (rule.regex.test(body)) {
        violations.push({ file: filePath, rule: rule.id, message: rule.message })
      }
    }
  }
  return violations
}

function collectTestFiles(directories) {
  const collected = {}
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (/(?:\.test\.|\.spec\.|\.db\.test\.)(?:ts|tsx|mts|mjs|js)$/.test(entry.name)) {
        const rel = relative(ROOT, fullPath).replaceAll('\\', '/')
        if (rel === 'scripts/ci/scripted-model-acceptance-guard.test.mjs') continue
        collected[rel] = readFileSync(fullPath, 'utf8')
      }
    }
  }
  for (const dir of directories) walk(join(ROOT, dir))
  return collected
}

test('ADR 2026-11-20-1855: CI and nightly workflows never invoke live external LLM endpoints or secrets', () => {
  const workflows = {}
  for (const rel of CI_WORKFLOWS) {
    const fullPath = join(ROOT, rel)
    if (existsSync(fullPath)) workflows[rel] = readFileSync(fullPath, 'utf8')
  }
  assert.ok(Object.keys(workflows).length > 0, 'at least one CI workflow must be scanned')
  assert.deepEqual(findScriptedModelViolations(workflows, { checkWorkflowSecrets: true }), [])
})

test('ADR 2026-11-20-1855: unit and acceptance test suites never call live external LLM provider endpoints', () => {
  const testFiles = collectTestFiles(['lib', 'tests', 'scripts/ci'])
  assert.ok(Object.keys(testFiles).length > 0, 'test files must be present')
  assert.deepEqual(findScriptedModelViolations(testFiles), [])
})

test('scripted-model guard catches live external LLM calls and workflow secrets while allowing local LiteLLM mocks', () => {
  const synthetic = {
    'tests/bad-openai.test.ts': 'await fetch("https://api.openai.com/v1/responses", { method: "POST" })',
    'tests/bad-anthropic.test.ts': 'await axios.post("https://api.anthropic.com/v1/messages", {})',
    '.github/workflows/bad.yml': [
      'env:',
      '  OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}',
      'run: curl -s https://api.anthropic.com/v1/messages',
    ].join('\n'),
    'tests/good-litellm-mock.test.ts': [
      '// Mock LiteLLM HTTP boundary only (ADR 2026-11-20-1855).',
      'await fetch("http://127.0.0.1:4000/v1/chat/completions", { method: "POST" })',
    ].join('\n'),
  }
  const violations = findScriptedModelViolations(synthetic, { checkWorkflowSecrets: true })
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      '.github/workflows/bad.yml:no-live-llm-curl-call',
      '.github/workflows/bad.yml:no-live-llm-provider-secret-in-ci',
      'tests/bad-anthropic.test.ts:no-live-llm-http-call',
      'tests/bad-openai.test.ts:no-live-llm-http-call',
    ],
  )
})
