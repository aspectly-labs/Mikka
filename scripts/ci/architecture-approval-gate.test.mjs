import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import {
  detectArchitecturalSurfaces,
  detectBaselineJsonGrowth,
  detectInlineSuppressions,
  evaluateArchitectureApprovalGate,
  isNewPatchBaselinePath,
  isNewPolicyScriptPath,
  isPackageVisibilityManifestPath,
  packageExportsChanged,
  packageVisibilityState,
  parseGitNameStatus,
  stripHtmlComments,
  validateCodeownersCoverage,
} from './architecture-approval-gate.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const GATE_SCRIPT = resolve(REPO_ROOT, 'scripts/ci/architecture-approval-gate.mjs')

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

test('Rule M1 hard-blocks any new baseline, allowlist, exception, or ledger JSON under scripts/ or tests/ even with ADR and approval', () => {
  for (const path of [
    'scripts/new-check-baseline.json',
    'scripts/semantic-lint/foo-allowlist.json',
    'scripts/custom-exception.json',
    'tests/legacy-ledger.json',
  ]) {
    assert.equal(isNewPatchBaselinePath(path), true, path)
    const blocked = evaluateArchitectureApprovalGate({
      files: [
        { path, status: 'A' },
        { path: 'docs/design/decisions/2027-01-02-0001-try-bypass.md', status: 'A' },
      ],
      prBody: 'Refs: #5238\nArchitecture-Approval: Alex',
    })
    assert.equal(blocked.ok, false, path)
    assert.equal(blocked.hardBlocked, true, path)
    assert.equal(blocked.hardBlocks[0]?.rule, 'M1')
    assert.match(blocked.missingReason, /Standing Rule #10/)
  }

  // Deleting an old baseline file is always allowed.
  const deleted = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/route-guard-baseline.json', status: 'D' }],
  })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.hardBlocked, false)
})

test('Rule M2 hard-blocks existing baseline or compat-ledger growth and allows strict shrinking or deletion', () => {
  // Increasing numeric cap or adding a new key fails even with ADR + approval.
  const inflatedKnip = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/knip-baseline.json', status: 'M' }],
    jsonDiffsByFile: {
      'scripts/knip-baseline.json': {
        before: { version: 1, count: 10, entries: ['a', 'b'] },
        after: { version: 1, count: 11, entries: ['a', 'b', 'c'] },
      },
    },
    prBody: 'docs/design/decisions/2027-01-02-0001-x.md\nArchitecture-Approval: Alex',
  })
  assert.equal(inflatedKnip.ok, false)
  assert.equal(inflatedKnip.hardBlocked, true)
  assert.equal(inflatedKnip.hardBlocks[0]?.rule, 'M2')

  // Swapping an entry without changing length still fails (new entry added).
  const swapped = detectBaselineJsonGrowth(
    'scripts/knip-baseline.json',
    { version: 1, count: 2, entries: ['a', 'b'] },
    { version: 1, count: 2, entries: ['a', 'c'] },
  )
  assert.ok(swapped.some(line => line.includes('added or mutated entry')))

  // Adding a new key or raising a per-file count in tenant-sql-baseline fails.
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/semantic-lint/tenant-sql-baseline.json',
      { 'lib/a.ts': { fingerprints: { abc: 1 } } },
      { 'lib/a.ts': { fingerprints: { abc: 2 } } },
    ).length > 0,
  )
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/semantic-lint/tenant-sql-baseline.json',
      { 'lib/a.ts': { fingerprints: { abc: 1 } } },
      { 'lib/a.ts': { fingerprints: { abc: 1, def: 1 } } },
    ).length > 0,
  )

  // Adding a new shim or mutating an existing shim's deadline/owner/condition in compat-lifecycle-ledger.json is hard-blocked.
  const addedShim = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/compat-lifecycle-ledger.json', status: 'M' }],
    addedLinesByFile: { 'scripts/compat-lifecycle-ledger.json': '  "id": "new-shim",' },
    jsonDiffsByFile: {
      'scripts/compat-lifecycle-ledger.json': {
        before: { version: 1, shims: [{ id: 'old', path: 'lib/old.ts', verifyDeleteBy: '2027-03-01' }] },
        after: {
          version: 1,
          shims: [
            { id: 'old', path: 'lib/old.ts', verifyDeleteBy: '2027-03-01' },
            { id: 'new-shim', path: 'lib/new.ts', verifyDeleteBy: '2027-04-01' },
          ],
        },
      },
    },
    prBody: 'Architecture-Approval: #5238',
  })
  assert.equal(addedShim.ok, false)
  assert.equal(addedShim.hardBlocked, true)
  assert.equal(addedShim.hardBlocks[0]?.rule, 'M2')

  const pushedDeadline = detectBaselineJsonGrowth(
    'scripts/compat-lifecycle-ledger.json',
    { version: 1, shims: [{ id: 'old', path: 'lib/old.ts', owner: '#1', verifyDeleteBy: '2027-03-01', retireCondition: 'delete' }] },
    { version: 1, shims: [{ id: 'old', path: 'lib/old.ts', owner: '#1', verifyDeleteBy: '2028-01-01', retireCondition: 'delete' }] },
  )
  assert.ok(pushedDeadline.some(line => line.includes('added or mutated entry')))

  const deletedShim = detectBaselineJsonGrowth(
    'scripts/compat-lifecycle-ledger.json',
    { version: 1, shims: [{ id: 'old', path: 'lib/old.ts', verifyDeleteBy: '2027-03-01' }] },
    { version: 1, shims: [] },
  )
  assert.deepEqual(deletedShim, [])

  // Shrinking baselines passes M2; anti-bloat summary only permits numeric growth on filesScanned/totalProductionLines.
  const shrunkKnip = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/knip-baseline.json', status: 'M' }],
    jsonDiffsByFile: {
      'scripts/knip-baseline.json': {
        before: { version: 1, count: 10, entries: ['a', 'b'] },
        after: { version: 1, count: 9, entries: ['a'] },
      },
    },
  })
  assert.equal(shrunkKnip.ok, true)
  assert.equal(shrunkKnip.hardBlocked, false)

  assert.deepEqual(
    detectBaselineJsonGrowth(
      'scripts/anti-bloat-baseline.json',
      { version: 1, summary: { filesScanned: 2200, totalProductionLines: 190000 }, fileLines: { 'lib/a.ts': 490 } },
      { version: 1, summary: { filesScanned: 2210, totalProductionLines: 191000 }, fileLines: { 'lib/a.ts': 470 } },
    ),
    [],
  )
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/anti-bloat-baseline.json',
      { version: 1, summary: { filesScanned: 2200, totalProductionLines: 190000 }, fileLines: { 'lib/a.ts': 490 } },
      { version: 1, summary: { filesScanned: 2210, totalProductionLines: 191000, smuggled: 1 }, fileLines: { 'lib/a.ts': 470 } },
    ).some(line => line.includes('summary.smuggled added new key')),
  )
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/anti-bloat-baseline.json',
      { version: 1, summary: { filesScanned: 2200, totalProductionLines: 190000 }, fileLines: { 'lib/a.ts': 490 } },
      { version: 1, summary: { filesScanned: '2210', totalProductionLines: 191000 }, fileLines: { 'lib/a.ts': 470 } },
    ).some(line => line.includes('summary.filesScanned must remain a number')),
  )

  // desktop-output-schema-baseline.json frozenActions is grow-only (cannot lose entries or change type).
  assert.deepEqual(
    detectBaselineJsonGrowth(
      'scripts/desktop-output-schema-baseline.json',
      { unfrozenCount: 2, frozenActions: ['a.one'], unfrozenActions: ['b.two', 'c.three'] },
      { unfrozenCount: 1, frozenActions: ['a.one', 'b.two'], unfrozenActions: ['c.three'] },
    ),
    [],
  )
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/desktop-output-schema-baseline.json',
      { unfrozenCount: 2, frozenActions: ['a.one', 'b.two'], unfrozenActions: ['c.three'] },
      { unfrozenCount: 2, frozenActions: ['a.one'], unfrozenActions: ['c.three'] },
    ).some(line => line.includes('frozenActions regressed')),
  )
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/desktop-output-schema-baseline.json',
      { unfrozenCount: 2, frozenActions: ['a.one'], unfrozenActions: ['c.three'] },
      { unfrozenCount: 2, frozenActions: { smuggled: true }, unfrozenActions: ['c.three'] },
    ).some(line => line.includes('frozenActions must remain an array')),
  )

  // Mutating non-description scalar metadata like rule is rejected.
  assert.ok(
    detectBaselineJsonGrowth(
      'scripts/l5-anti-handroll-baseline.json',
      { version: 1, rule: 'mikka/no-handrolled-primitive-or-shim', files: { 'lib/a.ts': 1 } },
      { version: 1, rule: 'mikka/other-rule', files: { 'lib/a.ts': 1 } },
    ).some(line => line.includes('rule mutated value')),
  )
})

test('Rule M3a uses TypeScript comment trivia scanning to block real suppressions without false-flagging literals or JSDoc prose', () => {
  assert.deepEqual(detectInlineSuppressions('// @ts-ignore reason'), ['@ts-ignore'])
  assert.deepEqual(detectInlineSuppressions('// @TS-NOCHECK'), ['@TS-NOCHECK'])
  assert.deepEqual(detectInlineSuppressions('// @ts-expect-error bad type'), ['@ts-expect-error'])
  assert.deepEqual(detectInlineSuppressions('/*\n  oxlint-disable-next-line\n*/\nexport const x = 1'), ['oxlint-disable-next-line'])
  assert.deepEqual(detectInlineSuppressions('/**\n * oxlint-disable\n */\nexport const x = 1'), ['oxlint-disable'])
  assert.deepEqual(detectInlineSuppressions('const x = 1 // eslint-disable-line'), ['eslint-disable-line'])
  assert.deepEqual(detectInlineSuppressions('export const C = () => <div>{/* oxlint-disable */}</div>', { filePath: 'a.tsx' }), ['oxlint-disable'])
  assert.deepEqual(detectInlineSuppressions('const s = `a ${ x /* @ts-ignore */ }`'), ['@ts-ignore'])

  // Non-directives (strings, template text, regexes, JSX text, and JSDoc prose) must not false-flag.
  assert.deepEqual(detectInlineSuppressions('const msg = "// @ts-ignore"'), [])
  assert.deepEqual(detectInlineSuppressions('const s = `prefix ${x} // @ts-ignore`'), [])
  assert.deepEqual(detectInlineSuppressions('const re = /foo\\/\\/@ts-ignore/'), [])
  assert.deepEqual(detectInlineSuppressions('export const C = () => <div>// @ts-ignore</div>', { filePath: 'a.tsx' }), [])
  assert.deepEqual(detectInlineSuppressions('/**\n * never use oxlint-disable here\n */\nexport const x = 1'), [])

  const blocked = evaluateArchitectureApprovalGate({
    files: [{ path: 'lib/foo.ts', status: 'M' }],
    addedLinesByFile: { 'lib/foo.ts': '  // oxlint-disable-next-line no-explicit-any\n  const x: any = 1' },
    prBody: 'docs/design/decisions/2027-01-02-0001-x.md\nArchitecture-Approval: Alex',
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.hardBlocked, true)
  assert.equal(blocked.hardBlocks[0]?.rule, 'M3')

  const testFileAllowed = evaluateArchitectureApprovalGate({
    files: [{ path: 'lib/foo.test.ts', status: 'M' }],
    addedLinesByFile: { 'lib/foo.test.ts': '// @ts-ignore intentional invalid arg test' },
  })
  assert.equal(testFileAllowed.ok, true)
  assert.equal(testFileAllowed.hardBlocked, false)
})

test('Rule M3b requires an existing/added ADR file plus start-of-line Architecture-Approval for new policy or semantic-lint gate scripts', () => {
  for (const path of [
    'scripts/new-guard-policy.mjs',
    'scripts/New-Guard-Policy.MJS',
    'scripts/no-bad-pattern.test.mjs',
    'scripts/No-Bad-Pattern.TEST.mjs',
    'scripts/semantic-lint/rules/no-bad-thing.mjs',
    'scripts/semantic-lint/rules/No-Bad-Thing.MJS',
  ]) {
    assert.equal(isNewPolicyScriptPath(path), true, path)

    // Issue reference alone (#123) is insufficient.
    const issueOnly = evaluateArchitectureApprovalGate({
      files: [{ path, status: 'A' }],
      prBody: 'Fixes #1234',
    })
    assert.equal(issueOnly.ok, false, path)
    assert.equal(issueOnly.hardBlocked, false, path)
    assert.deepEqual(issueOnly.triggeredSurfaces.map(s => s.surface), ['patch-style-gate'])

    // Architecture-Approval without ADR file is insufficient.
    const approvalOnly = evaluateArchitectureApprovalGate({
      files: [{ path, status: 'A' }],
      prBody: 'Architecture-Approval: Alex',
    })
    assert.equal(approvalOnly.ok, false, path)

    // Inline/quoted prose mention of Architecture-Approval or placeholder values cannot spoof approval.
    for (const spoofBody of [
      'Mentions `Architecture-Approval: Alex` in inline prose without granting approval.',
      'Architecture-Approval: none',
      'Architecture-Approval:  none',
      'Architecture-Approval: TBD',
      'Architecture-Approval: self',
      'Architecture-Approval:  self',
      'Architecture-Approval:  `Alex`',
      'Architecture-Approval:   ',
    ]) {
      const spoofed = evaluateArchitectureApprovalGate({
        files: [
          { path, status: 'A' },
          { path: 'docs/design/decisions/2027-01-02-0001-justified-gate.md', status: 'A' },
        ],
        prBody: spoofBody,
      })
      assert.equal(spoofed.ok, false, `${path} (${spoofBody})`)
    }

    // Fabricated nonexistent ADR path cited in PR body fails M3b.
    const fakeAdr = evaluateArchitectureApprovalGate({
      files: [{ path, status: 'A' }],
      prBody: 'See docs/design/decisions/2027-01-02-9999-nonexistent.md\nArchitecture-Approval: Alex',
      adrExists: () => false,
    })
    assert.equal(fakeAdr.ok, false, path)

    // Existing verified ADR path + start-of-line Architecture-Approval passes.
    const existingAdr = evaluateArchitectureApprovalGate({
      files: [{ path, status: 'A' }],
      prBody: 'See docs/design/decisions/2026-12-25-0600-unify-warp-factory-and-stripe-standards.md\nArchitecture-Approval: Alex',
      adrExists: p => p === 'docs/design/decisions/2026-12-25-0600-unify-warp-factory-and-stripe-standards.md',
    })
    assert.equal(existingAdr.ok, true, path)

    // Newly added ADR file in the PR + start-of-line Architecture-Approval passes.
    const approved = evaluateArchitectureApprovalGate({
      files: [
        { path, status: 'A' },
        { path: 'docs/design/decisions/2027-01-02-0001-justified-gate.md', status: 'A' },
      ],
      prBody: 'Architecture-Approval: Alex (no type/DB/runtime primitive can enforce this invariant)',
    })
    assert.equal(approved.ok, true, path)
  }

  // Ordinary policy tests and modifying existing policy scripts do not trigger patch-style-gate.
  assert.equal(isNewPolicyScriptPath('scripts/route-guard-policy.test.mjs'), false)
  const modifiedExisting = evaluateArchitectureApprovalGate({
    files: [{ path: 'scripts/route-guard-policy.mjs', status: 'M' }],
  })
  assert.equal(modifiedExisting.ok, true)
  assert.equal(modifiedExisting.requiresApproval, false)
})

test('CLI end-to-end enforces M1, M2, M3a (including block-comment edits), and M3b (real ADR check) against real git diffs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mikka-arch-gate-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  const write = (file, content) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  const runGate = (extraEnv = {}) => spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--base', 'main', '--head', 'HEAD'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, ...extraEnv } },
  )

  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'gate@test.local')
  git('config', 'user.name', 'Gate Test')
  write('scripts/knip-baseline.json', JSON.stringify({ version: 1, count: 2, entries: ['a', 'b'] }, null, 2) + '\n')
  write('docs/design/decisions/2027-01-02-0001-demo.md', '# Demo ADR\nStatus: Accepted\n')
  write('lib/app.ts', '/*\n * existing block header\n */\nexport const ok = true\n')
  git('add', '-A')
  git('commit', '-qm', 'base')

  // M1: adding a new baseline JSON fails hard.
  git('checkout', '-qb', 'm1-new-baseline', 'main')
  write('scripts/fake-allowlist.json', '{}\n')
  git('add', '-A')
  git('commit', '-qm', 'add allowlist')
  const m1 = runGate({ PR_BODY: 'docs/design/decisions/2027-01-02-0001-demo.md\nArchitecture-Approval: Alex' })
  assert.equal(m1.status, 1)
  assert.match(m1.stderr, /HARD BLOCKED.*\[M1\]/s)

  // M2: growing existing baseline fails hard; shrinking passes.
  git('checkout', '-qb', 'm2-grow', 'main')
  write('scripts/knip-baseline.json', JSON.stringify({ version: 1, count: 3, entries: ['a', 'b', 'c'] }, null, 2) + '\n')
  git('add', '-A')
  git('commit', '-qm', 'grow baseline')
  const m2Grow = runGate({ PR_BODY: 'Architecture-Approval: Alex' })
  assert.equal(m2Grow.status, 1)
  assert.match(m2Grow.stderr, /HARD BLOCKED.*\[M2\]/s)

  git('checkout', '-qb', 'm2-shrink', 'main')
  write('scripts/knip-baseline.json', JSON.stringify({ version: 1, count: 1, entries: ['a'] }, null, 2) + '\n')
  git('add', '-A')
  git('commit', '-qm', 'shrink baseline')
  const m2Shrink = runGate()
  assert.equal(m2Shrink.status, 0, m2Shrink.stderr)

  // M3a: inserting a suppression directive inside an existing multi-line block comment fails hard.
  git('checkout', '-qb', 'm3a-block-edit', 'main')
  write('lib/app.ts', '/*\n * existing block header\n  oxlint-disable-next-line\n */\nexport const ok = true\n')
  git('add', '-A')
  git('commit', '-qm', 'insert directive into existing block comment')
  const m3aBlock = runGate({ PR_BODY: 'Architecture-Approval: Alex' })
  assert.equal(m3aBlock.status, 1)
  assert.match(m3aBlock.stderr, /HARD BLOCKED.*\[M3\]/s)

  // M3a: adding a string literal or JSDoc prose mentioning @ts-ignore passes cleanly.
  git('checkout', '-qb', 'm3a-prose-ok', 'main')
  write('lib/app.ts', '/*\n * existing block header\n * never use oxlint-disable here\n */\nexport const msg = "// @ts-ignore"\n')
  git('add', '-A')
  git('commit', '-qm', 'add prose and string literal')
  const m3aProse = runGate()
  assert.equal(m3aProse.status, 0, m3aProse.stderr)

  // M3b: adding new policy script fails with #123 alone or fabricated nonexistent ADR path, passes with real ADR + start-of-line approval.
  git('checkout', '-qb', 'm3b-policy', 'main')
  write('scripts/demo-policy.mjs', 'export const ok = true\n')
  git('add', '-A')
  git('commit', '-qm', 'add policy (#123)')
  const m3bFail = runGate({ PR_BODY: 'Refs: #123' })
  assert.equal(m3bFail.status, 1)
  assert.match(m3bFail.stderr, /patch-style-gate/)
  const m3bFakeAdr = runGate({
    PR_BODY: 'See docs/design/decisions/2027-01-02-9999-missing.md\nArchitecture-Approval: Alex',
  })
  assert.equal(m3bFakeAdr.status, 1)
  assert.match(m3bFakeAdr.stderr, /patch-style-gate/)
  const m3bPass = runGate({
    PR_BODY: 'See docs/design/decisions/2027-01-02-0001-demo.md\nArchitecture-Approval: Alex',
  })
  assert.equal(m3bPass.status, 0, m3bPass.stderr)
})
