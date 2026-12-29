import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  detectArchitecturalSurfaces,
  evaluateArchitectureApprovalGate,
  isPackageVisibilityManifestPath,
  packageExportsChanged,
  packageVisibilityState,
  parseGitNameStatus,
  stripHtmlComments,
  validateCodeownersCoverage,
} from './architecture-approval-gate.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')

test('zero false positives on routine bug fixes, tests, schema comments, and compat-shim deletions', () => {
  const routine = evaluateArchitectureApprovalGate({
    files: [
      { path: 'lib/threads/title.ts', status: 'M' },
      { path: 'app/api/threads/route.ts', status: 'M' },
      { path: 'packages/protocol/src/run.test.ts', status: 'M' },
      { path: 'scripts/ci/pr-size-policy.test.mjs', status: 'M' },
    ],
    prTitle: 'fix(threads): handle empty title fallback',
    prBody: '',
  })
  assert.equal(routine.ok, true)
  assert.equal(routine.requiresApproval, false)
  assert.deepEqual(routine.triggeredSurfaces, [])

  const schemaCommentOnly = evaluateArchitectureApprovalGate({
    files: [{ path: 'lib/db/schema.ts', status: 'M' }],
    addedLinesByFile: {
      'lib/db/schema.ts': '// Clarify thread_id ownership comment',
    },
    prTitle: 'docs(db): clarify schema comment',
  })
  assert.equal(schemaCommentOnly.ok, true)
  assert.equal(schemaCommentOnly.requiresApproval, false)

  const shimRetirementOnly = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/compat-lifecycle-ledger.json', status: 'M' }],
    addedLinesByFile: {
      'scripts/compat-lifecycle-ledger.json': '',
    },
    prTitle: 'chore(r7): retire legacy-run-chain compat shim',
  })
  assert.equal(shimRetirementOnly.ok, true)
  assert.equal(shimRetirementOnly.requiresApproval, false)
})

test('public package visibility changes require approval while dependency-only manifest edits do not', () => {
  const dependencyOnly = evaluateArchitectureApprovalGate({
    files: [{ path: 'packages/daemon/package.json', status: 'M' }],
    prTitle: 'chore(daemon): update dependency pin',
  })
  assert.equal(dependencyOnly.requiresApproval, false)

  const visibility = evaluateArchitectureApprovalGate({
    files: [{ path: 'packages/daemon/package.json', status: 'M', exportVisibility: true }],
    prTitle: 'feat(daemon): expose checkpoint contract',
  })
  assert.equal(visibility.requiresApproval, true)
  assert.equal(visibility.ok, false)
  assert.deepEqual(visibility.triggeredSurfaces.map(item => item.surface), ['public-package-visibility'])

  const approved = evaluateArchitectureApprovalGate({
    files: [{ path: 'packages/daemon/package.json', status: 'M', exportVisibility: true }],
    prBody: 'Architecture-Approval: #3484',
  })
  assert.equal(approved.ok, true)

  assert.equal(packageExportsChanged({ exports: { './a': './a.mjs' } }, { exports: { './a': './a.mjs' } }), false)
  assert.equal(packageExportsChanged({ exports: { './a': './a.mjs' } }, { exports: { './a': './a.mjs', './b': './b.mjs' } }), true)
  assert.equal(packageExportsChanged({ exports: { './a': './a.mjs' }, dependencies: { x: '1' } }, { exports: { './a': './a.mjs' }, dependencies: { x: '2' } }), false)

  assert.equal(isPackageVisibilityManifestPath('cloudflare/api/ingress/package.json'), true)
  assert.equal(isPackageVisibilityManifestPath('packages/daemon/package.json'), true)
  assert.equal(isPackageVisibilityManifestPath('packages/daemon/test/fixtures/package.json'), false)
  assert.equal(isPackageVisibilityManifestPath('scripts/ci/fixtures/package.json'), false)
  assert.equal(packageVisibilityState({
    beforeExists: true,
    afterExists: false,
    before: { exports: { './a': './a.mjs' } },
    after: undefined,
  }), true)
  assert.equal(packageVisibilityState({
    beforeExists: true,
    afterExists: false,
    before: { dependencies: { x: '1' } },
    after: undefined,
  }), false)
  assert.equal(packageVisibilityState({ beforeExists: false, afterExists: false }), false)

  const deletedVisibility = evaluateArchitectureApprovalGate({
    files: [{ path: 'cloudflare/api/ingress/package.json', status: 'D', exportVisibility: true }],
    prTitle: 'chore(ingress): delete deployment manifest',
  })
  assert.equal(deletedVisibility.requiresApproval, true)
  assert.deepEqual(deletedVisibility.triggeredSurfaces.map(item => item.surface), ['public-package-visibility'])
})

test('desktop RPC wire contract changes require approval, including deletion', () => {
  for (const path of [
    'lib/desktop-rpc/output-schemas.ts',
    'lib/desktop-rpc/registry.ts',
    'lib/desktop-rpc/schemas.ts',
    'lib/desktop-rpc/version.ts',
    'lib/desktop-rpc/wire.ts',
    'scripts/desktop-output-schema-baseline.json',
    'scripts/check-desktop-output-schemas.mjs',
    'scripts/generate-desktop-rpc-contract.mjs',
    'docs/architecture/desktop-rpc-contract.generated.json',
    'docs/architecture/desktop-rpc-contracts.md',
  ]) {
    const result = evaluateArchitectureApprovalGate({ files: [{ path, status: 'M' }] })
    assert.equal(result.requiresApproval, true, path)
    assert.equal(result.ok, false, path)
    assert.deepEqual(result.triggeredSurfaces.map(item => item.surface), ['public-wire-contract'])
  }

  const deleted = evaluateArchitectureApprovalGate({
    files: [{ path: 'docs/architecture/desktop-rpc-contract.generated.json', status: 'D' }],
  })
  assert.equal(deleted.requiresApproval, true)
  assert.equal(deleted.ok, false)

  const approved = evaluateArchitectureApprovalGate({
    files: [{ path: 'lib/desktop-rpc/output-schemas.ts', status: 'M' }],
    prBody: 'Architecture-Approval: #3484',
  })
  assert.equal(approved.ok, true)
})

test('detects all 5 major architectural and governance surfaces', () => {
  const surfaces = detectArchitecturalSurfaces({
    files: [
      { path: 'drizzle/20261207000000_add_audit_table.sql', status: 'A' },
      { path: 'lib/db/schema.ts', status: 'M' },
      { path: 'packages/protocol/src/version.ts', status: 'M' },
      { path: 'lib/desktop-rpc/output-schemas.ts', status: 'M' },
      { path: 'scripts/compat-lifecycle-ledger.json', status: 'M' },
      { path: 'AGENTS.md', status: 'M' },
      { path: '.github/workflows/ui-policy.yml', status: 'M' },
    ],
    addedLinesByFile: {
      'lib/db/schema.ts': "export const auditLedger = pgTable('audit_ledger', {",
      'scripts/compat-lifecycle-ledger.json': '  "id": "temp-compat-shim",',
    },
  })

  const categories = new Set(surfaces.map(s => s.surface))
  assert.deepEqual(categories, new Set([
    'db-schema-entity',
    'public-protocol-contract',
    'public-wire-contract',
    'compat-shim-ledger',
    'governance-and-ci-gates',
  ]))
})

test('fails closed when major architectural changes lack ADR/Spec/Issue authority or only have template comments', () => {
  const templateOnly = evaluateArchitectureApprovalGate({
    files: [{ path: 'packages/protocol/src/run.ts', status: 'M' }],
    prTitle: 'feat(protocol): add new field',
    prBody: '## What and why\n<!-- One or two sentences. Link MIK-xx / #nn. -->\nAdded field.',
  })
  assert.equal(templateOnly.requiresApproval, true)
  assert.equal(templateOnly.ok, false)
  assert.match(templateOnly.missingReason, /ADR, Spec, or Issue/)
  assert.equal(stripHtmlComments('a <!-- #123 --> b'), 'a  b')

  const retiredSpecifyRef = evaluateArchitectureApprovalGate({
    files: [{ path: 'AGENTS.md', status: 'M' }],
    prTitle: 'chore: edit governance',
    prBody: 'Retires .specify/memory/constitution.md without an ADR or Issue.',
  })
  assert.equal(retiredSpecifyRef.requiresApproval, true)
  assert.equal(retiredSpecifyRef.ok, false)
})

test('accepts ADR reference, Spec path, Issue ID, commit evidence, or new ADR file in PR', () => {
  const byAdr = evaluateArchitectureApprovalGate({
    files: [{ path: 'lib/db/schema.ts', status: 'M' }],
    addedLinesByFile: { 'lib/db/schema.ts': "export const foo = pgTable('foo', {" },
    prBody: 'Implements ADR 2026-12-06-1325 target schema.',
  })
  assert.equal(byAdr.ok, true)
  assert.equal(byAdr.evidence[0]?.kind, 'adr')

  const bySpec = evaluateArchitectureApprovalGate({
    files: [{ path: 'packages/protocol/src/version.ts', status: 'M' }],
    prBody: 'Spec: docs/engineering/templates/design-doc.md',
  })
  assert.equal(bySpec.ok, true)
  assert.equal(bySpec.evidence[0]?.kind, 'spec')

  const byIssueInCommit = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/ci/select.mjs', status: 'M' }],
    commitMessages: ['chore(ci): tighten selection gate (#4197)'],
  })
  assert.equal(byIssueInCommit.ok, true)
  assert.equal(byIssueInCommit.evidence[0]?.kind, 'issue')

  const byNewAdrFile = evaluateArchitectureApprovalGate({
    files: [
      { path: 'drizzle/20261207000100_new_entity.sql', status: 'A' },
      { path: 'docs/design/decisions/2026-12-07-0100-new-entity.md', status: 'A' },
    ],
    prTitle: 'feat(db): add new entity',
  })
  assert.equal(byNewAdrFile.ok, true)
  assert.equal(byNewAdrFile.evidence[0]?.kind, 'adr_file')
})


test('git rename parsing preserves the protected source removal', () => {
  const renamed = parseGitNameStatus('R100\tlib/desktop-rpc/output-schemas.ts\tlib/desktop-rpc/moved-output-schemas.ts')
  assert.deepEqual(renamed.map(({ path, status }) => ({ path, status })), [
    { path: 'lib/desktop-rpc/output-schemas.ts', status: 'D' },
    { path: 'lib/desktop-rpc/moved-output-schemas.ts', status: 'R' },
  ])
  const surfaces = detectArchitecturalSurfaces({ files: renamed })
  assert.ok(surfaces.some(item => item.surface === 'public-wire-contract' && item.path === 'lib/desktop-rpc/output-schemas.ts'))

  const copied = parseGitNameStatus('C100\tlib/desktop-rpc/output-schemas.ts\tlib/desktop-rpc/copy-output-schemas.ts')
  assert.deepEqual(copied.map(({ path, status }) => ({ path, status })), [
    { path: 'lib/desktop-rpc/copy-output-schemas.ts', status: 'C' },
  ])
})

test('.github/CODEOWNERS protects all required L4 architecture and governance surfaces', () => {
  const codeowners = readFileSync(resolve(REPO_ROOT, '.github/CODEOWNERS'), 'utf8')
  const check = validateCodeownersCoverage(codeowners, '@alexj11324')
  assert.equal(check.ok, true, `Missing CODEOWNERS entries for @alexj11324: ${check.missing.join(', ')}`)

  const incomplete = validateCodeownersCoverage('/AGENTS.md @alexj11324\n', '@alexj11324')
  assert.equal(incomplete.ok, false)
  assert.ok(incomplete.missing.includes('/docs/engineering/HANDBOOK.md'))
  assert.ok(incomplete.missing.includes('/scripts/ci/'))
})
