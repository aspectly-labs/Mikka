import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

/**
 * Canonical domain directories and modules governed by Five-Tier Truth
 * (docs/architecture/five-tier-truth.md): model IDs and pricing literals must come
 * from the runtime catalog/billing config rather than being hardcoded in domain code.
 */
const GUARDED_TARGETS = [
  'lib/threads',
  'lib/bots',
  'lib/subscriptions',
  'lib/billing',
  'lib/environments',
  'lib/user-work-status.ts',
  'lib/instructions-merge.ts',
  'lib/context-scope.ts',
]

// Static catalog/pricing registry files are the single source of truth; exclude if present.
const CATALOG_ALLOWLIST = new Set([
  'lib/billing/catalog.ts',
  'lib/billing/plan-catalog.ts',
  'lib/billing/plans.ts',
])

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

const HARDCODING_RULES = [
  {
    id: 'no-hardcoded-model-id',
    regex: /['"`](?:claude-(?:3|sonnet|opus|haiku)[a-z0-9._-]*|gpt-(?:4|4o|4\.1|5)[a-z0-9._-]*|o[134]-(?:mini|pro|preview)[a-z0-9._-]*|gemini-(?:2|2\.5|3)[a-z0-9._-]*|deepseek-(?:chat|reasoner|r1|v3)[a-z0-9._-]*|grok-[234][a-z0-9._-]*)['"`]/i,
    message: 'Domain modules must not hardcode provider model IDs; resolve from model catalog / runtime config (Five-Tier Truth)',
  },
  {
    id: 'no-hardcoded-price-literal',
    regex: /\b(?:pricePerMillionTokens|usdPerMillionTokens|usdPer1kTokens|monthlyPriceUsd|planPriceUsd|creditPriceUsd|inputCostPerMillion|outputCostPerMillion)\s*[:=]\s*\d+(?:\.\d+)?\b/,
    message: 'Domain modules must not hardcode USD pricing literals; read from billing catalog/runtime config (Five-Tier Truth)',
  },
  {
    id: 'no-hardcoded-dollar-tier-string',
    regex: /['"`]\$\d+(?:\.\d{2})?\s*\/\s*(?:mo|month|year|1M|M\s*tokens?)['"`]/i,
    message: 'Domain modules must not hardcode formatted USD price strings (Five-Tier Truth)',
  },
]

function findHardcodingViolations(files) {
  const violations = []
  for (const [filePath, rawSource] of Object.entries(files)) {
    if (CATALOG_ALLOWLIST.has(filePath)) continue
    const code = stripComments(rawSource)
    for (const rule of HARDCODING_RULES) {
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

test('Five-Tier Truth: canonical domain modules contain zero hardcoded model IDs or USD pricing literals', () => {
  const files = collectTargetFiles(GUARDED_TARGETS)
  assert.ok(Object.keys(files).length > 0, 'at least one canonical domain module must be scanned')
  assert.deepEqual(findHardcodingViolations(files), [])
})

test('hardcoding guard catches model IDs and pricing literals while allowing catalog files and comments', () => {
  const synthetic = {
    'lib/threads/bad-model.ts': 'export const FALLBACK = "claude-opus-4-1"',
    'lib/subscriptions/bad-gpt.ts': 'export const DEFAULT = "gpt-5-codex"',
    'lib/billing/bad-price.ts': 'export const monthlyPriceUsd = 20',
    'lib/billing/bad-label.ts': 'export const BADGE = "$20/month"',
    'lib/billing/catalog.ts': 'export const monthlyPriceUsd = 20',
    'lib/threads/good.ts': [
      '// Never hardcode claude-opus-4-1 or monthlyPriceUsd = 20.',
      'export function resolveModel(catalog: { defaultModelId: string }) { return catalog.defaultModelId }',
    ].join('\n'),
  }
  const violations = findHardcodingViolations(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'lib/billing/bad-label.ts:no-hardcoded-dollar-tier-string',
      'lib/billing/bad-price.ts:no-hardcoded-price-literal',
      'lib/subscriptions/bad-gpt.ts:no-hardcoded-model-id',
      'lib/threads/bad-model.ts:no-hardcoded-model-id',
    ],
  )
})
