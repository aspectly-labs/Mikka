import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

const FORBIDDEN_PATTERNS = [
  {
    id: 'interactive-codex-approval-policy',
    regex: /\bapprovalPolicy\s*:\s*['"](?:on-request|untrusted|on-failure|ask)['"]/,
    message: 'Codex runs must use approvalPolicy: "never" (ADR 2026-11-27-1615)',
  },
  {
    id: 'interactive-codex-config-approval-policy',
    regex: /\bapproval_policy\s*=\s*['"](?:on-request|untrusted|on-failure|ask)['"]/,
    message: 'Codex config must use approval_policy = "never" (ADR 2026-11-27-1615)',
  },
  {
    id: 'interactive-claude-permission-mode',
    regex: /\bpermissionMode\s*:\s*['"](?:default|acceptEdits|ask)['"]/,
    message: 'Claude Code runs must use permissionMode: "bypassPermissions" (ADR 2026-11-27-1615)',
  },
  {
    id: 'permission-or-consent-prompt-kind',
    regex: /\bkind\s*:\s*['"](?:permission_approval|consent_ask|write_approval)['"]/,
    message: 'Permission and consent prompt kinds are forbidden (ADR 2026-11-27-1615 / 1720)',
  },
  {
    id: 'remembered-approval-path',
    regex: /\b(?:alwaysApprove|rememberApproval|allowForThisTask|approvedForRun)\b/,
    message: 'Remembered-approval / per-run consent paths are forbidden (ADR 2026-11-27-1615 / 1720)',
  },
  {
    id: 'computer-approval-copy-key',
    regex: /['"]Computer\.approval\./,
    message: 'Computer.approval.* consent strings are retired (ADR 2026-11-27-1720)',
  },
]

function findPermissionApprovalViolations(files) {
  const violations = []
  for (const [filePath, source] of Object.entries(files)) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(source)) {
        violations.push({ file: filePath, rule: rule.id, message: rule.message })
      }
    }
  }
  return violations
}

function collectRuntimeFiles(directories) {
  const collected = {}
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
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

test('ADR 2026-11-27-1615: all Claude Code and Codex execution entrypoints enforce full-access no-approval flags', () => {
  const claudeAdapter = readFileSync(join(ROOT, 'packages/daemon/src/adapters/claude.ts'), 'utf8')
  assert.match(claudeAdapter, /permissionMode:\s*["']bypassPermissions["']/)
  assert.match(claudeAdapter, /allowDangerouslySkipPermissions:\s*true/)

  const claudePrewarm = readFileSync(join(ROOT, 'packages/daemon/src/adapters/claude-prewarm.ts'), 'utf8')
  assert.match(claudePrewarm, /permissionMode:\s*["']bypassPermissions["']/)

  const claudeSpare = readFileSync(join(ROOT, 'packages/daemon/src/anonymous-claude-spare.ts'), 'utf8')
  assert.match(claudeSpare, /permissionMode:\s*["']bypassPermissions["']/)
  assert.match(claudeSpare, /allowDangerouslySkipPermissions:\s*true/)

  const codexAdapter = readFileSync(join(ROOT, 'packages/daemon/src/adapters/codex.ts'), 'utf8')
  assert.match(codexAdapter, /approvalPolicy:\s*["']never["']/)
  assert.match(codexAdapter, /sandbox:\s*["']danger-full-access["']/)

  const harnessHome = readFileSync(join(ROOT, 'packages/daemon/src/agents/harness-home.ts'), 'utf8')
  assert.match(harnessHome, /approval_policy\s*=\s*"never"/)
  assert.match(harnessHome, /sandbox_mode\s*=\s*"danger-full-access"/)
})

test('ADR 2026-11-27-1615 & 1720: protocol policy bans active ask decisions while preserving workspace computer-use Block', () => {
  const policy = readFileSync(join(ROOT, 'packages/protocol/src/agent-policy.ts'), 'utf8')
  assert.match(policy, /PERMISSION_DECISIONS\s*=\s*\[\s*["']allow["']\s*,\s*["']deny["']\s*\]/)
  assert.match(policy, /value\s*===\s*["']ask["']\s*\?\s*["']allow["']\s*:\s*value/)
  assert.match(policy, /\bcomputer_use\b/)
})

test('ADR 2026-11-27-1615 & 1720: runtime source contains zero interactive permission-approval or consent-ask paths', () => {
  const runtimeFiles = collectRuntimeFiles(['packages/daemon/src', 'lib', 'app/api', 'app/actions'])
  // Legacy schema column definition (`approvedForRun`) in lib/db/schema.ts stays read/write unused for older builds (ADR 2026-11-27-1720).
  delete runtimeFiles['lib/db/schema.ts']
  const violations = findPermissionApprovalViolations(runtimeFiles)
  assert.deepEqual(violations, [])
})

test('guard self-test catches reintroduction of permission prompts, non-never approval policies, and consent asks', () => {
  const synthetic = {
    'a.ts': 'const cfg = { approvalPolicy: "on-request" }',
    'b.ts': 'const cfg = { permissionMode: "acceptEdits" }',
    'c.ts': 'const q = { kind: "permission_approval" }',
    'd.ts': 'const flag = { alwaysApprove: true }',
    'e.ts': 't("Computer.approval.title")',
    'ok.ts': 'const ok = { permissionMode: "bypassPermissions", approvalPolicy: "never", computerUse: "block" }',
  }
  const violations = findPermissionApprovalViolations(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'a.ts:interactive-codex-approval-policy',
      'b.ts:interactive-claude-permission-mode',
      'c.ts:permission-or-consent-prompt-kind',
      'd.ts:remembered-approval-path',
      'e.ts:computer-approval-copy-key',
    ],
  )
})
