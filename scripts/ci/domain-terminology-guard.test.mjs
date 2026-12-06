import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

/**
 * Canonical domain contract directories and modules governed by
 * ADR 2026-12-06-1325 (3 core objects: Bot, Thread, Environment; internal-only Run;
 * retired Project; Capy-style Captains without Promote/Demote).
 */
const DOMAIN_GUARD_TARGETS = [
  'lib/threads',
  'lib/bots',
  'lib/subscriptions',
  'lib/user-work-status.ts',
  'lib/instructions-merge.ts',
  'lib/context-scope.ts',
]

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

const TERMINOLOGY_RULES = [
  {
    id: 'no-promote-demote-captain',
    regex: /\b(?:promoteCaptain|demoteCaptain|promoteToCaptain|demoteFromCaptain|promote_captain|demote_captain|canPromoteCaptain|canDemoteCaptain)\b/,
    message: 'Bots are Capy-style Captains without Promote/Demote (ADR 2026-12-06-1325)',
  },
  {
    id: 'no-public-schema-run-id',
    regex: /export\s+const\s+(?:public|user)[A-Za-z0-9_]*Schema\s*=\s*z\.(?:strictObject|object)\(\{[^}]*\b(?:runId|agentRunId)\s*:/,
    message: 'Internal Run IDs (`runId` / `agentRunId`) must never be exposed in public/user Zod schemas (ADR 2026-12-06-1325)',
  },
  {
    id: 'no-retired-project-domain-key',
    regex: /\b(?:workspace_projects|projectScope|activeProjectId)\b/,
    message: 'Retired Project domain terminology must not re-enter new canonical domain modules; use Environment (`workspace_environments`) (ADR 2026-12-06-1325)',
  },
  {
    id: 'no-retired-project-schema-field',
    regex: /export\s+const\s+[A-Za-z0-9_]*Schema\s*=\s*z\.(?:strictObject|object)\(\{[^}]*\bprojectId\s*:/,
    message: 'New canonical domain Zod schemas must use `environmentId`, never retired `projectId` (ADR 2026-12-06-1325)',
  },
]

function findDomainTerminologyViolations(files) {
  const violations = []
  for (const [filePath, rawSource] of Object.entries(files)) {
    const code = stripComments(rawSource)
    for (const rule of TERMINOLOGY_RULES) {
      if (rule.regex.test(code)) {
        violations.push({ file: filePath, rule: rule.id, message: rule.message })
      }
    }
  }
  return violations
}

function collectDomainFiles(targets) {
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

test('ADR 2026-12-06-1325: canonical domain modules have zero retired Project, Promote/Demote, or public runId regressions', () => {
  const files = collectDomainFiles(DOMAIN_GUARD_TARGETS)
  assert.ok(Object.keys(files).length > 0, 'at least one canonical domain module must be present to guard')
  const violations = findDomainTerminologyViolations(files)
  assert.deepEqual(violations, [])
})

test('domain terminology guard catches Promote/Demote, public runId schemas, and retired Project keys while allowing comments and Environment contracts', () => {
  const synthetic = {
    'lib/bots/bad-captain.ts': 'export function promoteCaptain(botId: string) { return botId }',
    'lib/threads/bad-public.ts': 'export const publicThreadSchema = z.strictObject({ threadId: z.uuid(), runId: z.uuid() })',
    'lib/threads/bad-project-table.ts': 'export const TABLE = "workspace_projects"',
    'lib/threads/bad-project-schema.ts': 'export const threadBindingSchema = z.strictObject({ threadId: z.uuid(), projectId: z.uuid() })',
    'lib/threads/good-thread.ts': [
      '// Legacy Project (`projectId`) and Promote/Demote Captain concepts are retired; internal runId is stripped.',
      'export const publicThreadSchema = z.strictObject({ threadId: z.uuid(), environmentId: z.uuid().nullable(), status: z.string() })',
    ].join('\n'),
  }
  const violations = findDomainTerminologyViolations(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'lib/bots/bad-captain.ts:no-promote-demote-captain',
      'lib/threads/bad-project-schema.ts:no-retired-project-schema-field',
      'lib/threads/bad-project-table.ts:no-retired-project-domain-key',
      'lib/threads/bad-public.ts:no-public-schema-run-id',
    ],
  )
})
