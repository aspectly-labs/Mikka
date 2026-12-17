import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  classifyPrSize,
  DEFAULT_MAX_READY_WIP,
  evaluateReadyWipLimit,
  isIgnoredForPrSize,
  sizeLabelForLines,
} from './pr-size-policy.mjs'

test('sizeLabelForLines classifies XS, S, M (sweet spot 200-600), L, and XL accurately', () => {
  assert.equal(sizeLabelForLines(0), 'size/XS')
  assert.equal(sizeLabelForLines(49), 'size/XS')
  assert.equal(sizeLabelForLines(50), 'size/S')
  assert.equal(sizeLabelForLines(199), 'size/S')
  assert.equal(sizeLabelForLines(200), 'size/M')
  assert.equal(sizeLabelForLines(600), 'size/M')
  assert.equal(sizeLabelForLines(601), 'size/L')
  assert.equal(sizeLabelForLines(1200), 'size/L')
  assert.equal(sizeLabelForLines(1201), 'size/XL')
  assert.throws(() => sizeLabelForLines(-1), /PR_SIZE_EFFECTIVE_LINES_INVALID/)
})

test('classifyPrSize ignores lockfiles/generated artifacts and identifies 200-600 line vertical slices', () => {
  assert.equal(isIgnoredForPrSize('pnpm-lock.yaml'), true)
  assert.equal(isIgnoredForPrSize('docs/architecture/desktop-rpc-contract.generated.json'), true)
  assert.equal(isIgnoredForPrSize('docs/generated/facts.json'), true)
  assert.equal(isIgnoredForPrSize('lib/threads/contract.ts'), false)

  const verticalSlice = classifyPrSize({
    wiredToProductionCaller: true,
    files: [
      { path: 'lib/threads/feature.ts', additions: 180, deletions: 20 },
      { path: 'app/api/threads/route.ts', additions: 60, deletions: 10 },
      { path: 'lib/threads/feature.test.ts', additions: 140, deletions: 0 },
      { path: 'pnpm-lock.yaml', additions: 3000, deletions: 2000 },
    ],
  })

  assert.equal(verticalSlice.label, 'size/M')
  assert.equal(verticalSlice.effectiveLines, 410)
  assert.equal(verticalSlice.countedFiles, 3)
  assert.equal(verticalSlice.ignoredFiles, 1)
  assert.equal(verticalSlice.inSweetSpot, true)
  assert.equal(verticalSlice.isUnwiredFragment, false)
  assert.equal(verticalSlice.fragmentWarning, null)
})

test('classifyPrSize warns on small unwired single-file fragment PRs', () => {
  const fragment = classifyPrSize({
    wiredToProductionCaller: false,
    files: [
      { path: 'lib/threads/unwired-contract.ts', additions: 90, deletions: 0 },
      { path: 'lib/threads/unwired-contract.test.ts', additions: 60, deletions: 0 },
    ],
  })

  assert.equal(fragment.label, 'size/S')
  assert.equal(fragment.isUnwiredFragment, true)
  assert.match(fragment.fragmentWarning ?? '', /200-600/)
  assert.match(fragment.fragmentWarning ?? '', /knip/)
})

test('evaluateReadyWipLimit enforces <= 10 concurrent Ready PRs and routes overflow to --draft', () => {
  assert.equal(DEFAULT_MAX_READY_WIP, 10)
  assert.deepEqual(evaluateReadyWipLimit({ openReadyPrCount: 10 }), {
    openReadyPrCount: 10,
    maxReadyWip: 10,
    withinLimit: true,
    requireDraft: false,
    excess: 0,
  })
  assert.deepEqual(evaluateReadyWipLimit({ openReadyPrCount: 13 }), {
    openReadyPrCount: 13,
    maxReadyWip: 10,
    withinLimit: false,
    requireDraft: true,
    excess: 3,
  })
  assert.throws(() => evaluateReadyWipLimit({ openReadyPrCount: -1 }), /PR_WIP_OPEN_COUNT_INVALID/)
})

test('cancel-on-pr-close.yml is pinned to a 40-char SHA, bounded to 5m, and protects main/fork branches', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/cancel-on-pr-close.yml', import.meta.url), 'utf8')
  assert.match(workflow, /types:\s*\[closed,\s*converted_to_draft\]/)
  assert.match(workflow, /timeout-minutes:\s*5/)
  assert.match(workflow, /^concurrency:/m)
  assert.match(workflow, /cancel-in-progress:\s*false/)
  assert.match(workflow, /uses:\s*actions\/github-script@[0-9a-f]{40}/)
  assert.match(workflow, /headBranch === 'main'/)
  assert.match(workflow, /cancelWorkflowRun/)
})
