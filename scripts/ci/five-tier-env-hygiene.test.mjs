import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

/**
 * Canonical domain contract directories and modules governed by
 * Five-Tier Truth & anti-hardcoding invariants (docs/architecture/five-tier-truth.md):
 * zero raw `process.env`, zero hardcoded hosts, and zero hardcoded model IDs.
 */
const FIVE_TIER_TARGETS = [
  'lib/threads',
  'lib/bots',
  'lib/subscriptions',
  'lib/billing',
  'lib/user-work-status.ts',
  'lib/instructions-merge.ts',
  'lib/context-scope.ts',
]

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

const HYGIENE_RULES = [
  {
    id: 'no-raw-process-env',
    regex: /\bprocess\.env\b/,
    message: 'Domain modules must read environment configuration via lib/env/* instead of raw process.env (Five-Tier Truth)',
  },
  {
    id: 'no-hardcoded-host',
    regex: /['"`]https?:\/\/(?:(?:api|app|staging|prod|dev)\.mikka\.[a-z]+|localhost:\d+|127\.0\.0\.1:\d+)/i,
    message: 'Domain modules must not hardcode service or loopback hosts (Five-Tier Truth)',
  },
  {
    id: 'no-hardcoded-model-id',
    regex: /['"`](?:claude-(?:3|sonnet-4|opus-4|haiku-4)[a-z0-9._-]*|gpt-(?:4o|4\.1|5)[a-z0-9._-]*|o[34]-(?:mini|pro)[a-z0-9._-]*|gemini-(?:2\.5|3)[a-z0-9._-]*)['"`]/i,
    message: 'Domain modules must resolve model IDs from catalog/runtime config rather than hardcoding literals (Five-Tier Truth)',
  },
]

function findFiveTierViolations(files) {
  const violations = []
  for (const [filePath, rawSource] of Object.entries(files)) {
    const code = stripComments(rawSource)
    for (const rule of HYGIENE_RULES) {
      if (rule.regex.test(code)) {
        violations.push({ file: filePath, rule: rule.id, message: rule.message })
      }
    }
  }
  return violations
}

function collectTargetFiles(targets) {
  const collected = {}
  const walk = fullPath => {
    if (!existsSync(fullPath)) return
    const stat = statSync(fullPath)
    if (stat.isFile()) {
      const rel = relative(ROOT, fullPath).replaceAll('\\', '/')
      collected[rel] = readFileSync(fullPath, 'utf8')
      return
    }
    for (const entry of readdirSync(fullPath, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const child = join(fullPath, entry.name)
      if (entry.isDirectory()) {
        walk(child)
      } else if (/\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name) && !/(?:\.test\.|\.spec\.|\.db\.test\.)/.test(entry.name)) {
        const rel = relative(ROOT, child).replaceAll('\\', '/')
        collected[rel] = readFileSync(child, 'utf8')
      }
    }
  }
  for (const target of targets) walk(join(ROOT, target))
  return collected
}

test('Five-Tier Truth: canonical domain modules have zero raw process.env, hardcoded hosts, or hardcoded model IDs', () => {
  const files = collectTargetFiles(FIVE_TIER_TARGETS)
  assert.ok(Object.keys(files).length > 0, 'at least one canonical domain module must be present to guard')
  const violations = findFiveTierViolations(files)
  assert.deepEqual(violations, [])
})

test('Five-Tier Truth guard catches raw process.env, hardcoded hosts, and model IDs while allowing lib/env and comments', () => {
  const synthetic = {
    'lib/threads/bad-env.ts': 'export const url = process.env.API_URL',
    'lib/bots/bad-host.ts': 'export const endpoint = "https://api.mikka.dev/v1/threads"',
    'lib/billing/bad-local.ts': 'export const local = "http://127.0.0.1:3000/api"',
    'lib/subscriptions/bad-model.ts': 'export const DEFAULT_MODEL = "claude-sonnet-4-5"',
    'lib/threads/good.ts': [
      '// Never use process.env or hardcode https://api.mikka.dev or claude-sonnet-4-5.',
      'import { readEnv } from "@/lib/env/server"',
      'export const endpoint = readEnv("MIKKA_PUBLIC_ORIGIN")',
    ].join('\n'),
  }
  const violations = findFiveTierViolations(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'lib/billing/bad-local.ts:no-hardcoded-host',
      'lib/bots/bad-host.ts:no-hardcoded-host',
      'lib/subscriptions/bad-model.ts:no-hardcoded-model-id',
      'lib/threads/bad-env.ts:no-raw-process-env',
    ],
  )
})
