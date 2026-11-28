import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptanceSection, inspectAcceptance } from './pr-acceptance-check.mjs'

const evidence = `## Acceptance
Runtime: device
Model: scripted (fake LiteLLM)
Commit: 679022e02d24c445bcf23235e1e68ff757830d84
Fixtures: tool-then-text.jsonl
Items: 1, 2, 5 — 3/3 passed
`
const screenshot = '![Thread tool result](https://github.com/user-attachments/assets/example-capture)'

test('accepts a version-bound scripted local-loop declaration and item summary', () => {
  assert.equal(inspectAcceptance({ body: evidence, files: ['lib/run.ts'] }).status, 'pass')
})

test('requires a visible non-placeholder section', async t => {
  for (const [name, body, error] of [
    ['missing', '## What and why\nFix a task.', 'acceptance.missing'],
    ['empty template comment', '## Acceptance\n<!-- Add evidence here -->', 'acceptance.placeholder'],
    ['placeholder', '## Acceptance\nTBD', 'acceptance.placeholder'],
    ['commented section', '<!-- ## Acceptance\nNot needed: documentation -->', 'acceptance.missing'],
    ['example in a fence', '```md\n## Acceptance\nNot needed: documentation\n```', 'acceptance.missing'],
    ['fenced declaration', '## Acceptance\n```md\nNot needed: documentation\n```', 'acceptance.placeholder'],
    ['unclosed fenced declaration', '## Acceptance\n```md\nNot needed: documentation', 'acceptance.placeholder'],
    ['indented declaration', '## Acceptance\n    Not needed: documentation', 'acceptance.placeholder'],
    ['duplicate', `${evidence}\n## Acceptance\nNot needed: docs`, 'acceptance.duplicate'],
  ]) await t.test(name, () => assert(inspectAcceptance({ body }).errors.includes(error)))
})

test('UI screenshots belong to Acceptance, with a reasoned exemption available', () => {
  const files = ['components/tasks/task-row.tsx']
  assert(inspectAcceptance({ body: evidence, files }).errors.includes('acceptance.screenshot-missing'))
  assert.equal(inspectAcceptance({ body: `${evidence}\n${screenshot}`, files }).status, 'pass')
  assert(inspectAcceptance({ body: `${evidence}\n## Other\n${screenshot}`, files }).errors.includes('acceptance.screenshot-missing'))
  assert(inspectAcceptance({ body: `${evidence}\n\`\`\`md\n${screenshot}\n\`\`\``, files }).errors.includes('acceptance.screenshot-missing'))
  assert.equal(inspectAcceptance({ body: '## Acceptance\nNot needed: pure prop type refactor covered by task-row tests.', files }).status, 'pass')
})

test('detects renamed UI files and does not require screenshots for API handlers or tests', () => {
  assert(inspectAcceptance({ body: evidence, files: [{ filename: 'lib/task-row.tsx', previous_filename: 'components/task-row.tsx' }] }).errors.includes('acceptance.screenshot-missing'))
  assert.equal(inspectAcceptance({ body: evidence, files: ['app/api/tasks/route.ts', 'app/actions/tasks.ts', 'components/task-row.test.tsx'] }).status, 'pass')
})

test('Not needed requires a concrete reason', async t => {
  for (const reason of ['', 'TBD', '<reason>', '...']) await t.test(reason || 'empty', () => {
    assert(inspectAcceptance({ body: `## Acceptance\nNot needed: ${reason}` }).errors.includes('acceptance.reason-missing'))
  })
  assert(inspectAcceptance({ body: '## Acceptance\nNot needed:\nOwner: someone' }).errors.includes('acceptance.reason-missing'))
})

test('Production only requires an external limitation, owner and internal account alias', () => {
  const body = '## Acceptance\nProduction only: OAuth callback needs the real provider installation.\nOwner: @alexj11324\nInternal account: shared SMOKE alias'
  assert.equal(inspectAcceptance({ body }).status, 'pass')
  for (const [line, error] of [
    ['Owner: @alexj11324', 'acceptance.owner-missing'],
    ['Internal account: shared SMOKE alias', 'acceptance.internal-account-missing'],
  ]) assert(inspectAcceptance({ body: body.replace(line, '') }).errors.includes(error))
  assert(inspectAcceptance({ body: body.replace('OAuth callback needs the real provider installation.', 'I did not run the tests.') }).errors.includes('acceptance.production-scope'))
  assert(inspectAcceptance({ body, files: ['app/settings/page.tsx'] }).errors.includes('acceptance.screenshot-missing'))
})

test('draft declarations are not acceptance passes and are evaluated when ready', () => {
  assert.equal(inspectAcceptance({ body: '', draft: true }).status, 'draft')
  assert.equal(inspectAcceptance({ body: '', draft: false }).status, 'fail')
})

test('evidence must identify runtime, scripted model, fixture and tested revision', () => {
  for (const [line, error] of [
    ['Runtime: device', 'acceptance.runtime-missing'],
    ['Model: scripted (fake LiteLLM)', 'acceptance.scripted-model-missing'],
    ['Commit: 679022e02d24c445bcf23235e1e68ff757830d84', 'acceptance.commit-missing'],
    ['Fixtures: tool-then-text.jsonl', 'acceptance.fixture-missing'],
    ['Items: 1, 2, 5 — 3/3 passed', 'acceptance.evidence-missing'],
  ]) assert(inspectAcceptance({ body: evidence.replace(line, '') }).errors.includes(error))
  for (const count of ['0/0 passed', '2/3 passed']) {
    assert(inspectAcceptance({ body: evidence.replace('3/3 passed', count) }).errors.includes('acceptance.evidence-missing'))
  }
})

test('section parsing retains report fences and nested headings', () => {
  assert.deepEqual(acceptanceSection('## Acceptance\n### Device\n```text\n3/3 passed\n```\n## Review\nignored'), ['### Device\n```text\n3/3 passed\n```'])
})

const serviceEvidence = `${evidence.replace('Runtime: device', 'Runtime: service')}
Environment: isolated Linux in the existing Docker Medium, with loopback PG17
Entry points: Worker — cloudflare/api/ingress/services.mjs over real loopback HTTP
Boundaries: real Worker handler and transport; external provider fixture; live provider acceptance remains pending.
Evidence: [Version-bound runtime report](https://github.com/example/project/issues/1#issuecomment-2)
`

test('accepts service declarations for actual API, Worker and CLI entry points', async t => {
  for (const entry of [
    'API — app/api/tasks/route.ts through BetterAuth, HTTP and PG17',
    'API — app/api/tasks/route.ts through in-process Request/Response, real BetterAuth and PG17; socket transport untested',
    'Worker — cloudflare/api/ingress/services.mjs through workerd and HTTP',
    'CLI: scripts/self-hosted-start.mjs through its application process',
  ]) await t.test(entry, () => {
    const body = serviceEvidence.replace(/^Entry points:.*$/m, `Entry points: ${entry}`)
    assert.equal(inspectAcceptance({ body }).status, 'pass')
  })
})

test('service declarations require concrete environment, entry points and boundaries', async t => {
  for (const [field, code] of [
    ['Environment', 'acceptance.service-environment-missing'],
    ['Entry points', 'acceptance.service-entry-points-missing'],
    ['Boundaries', 'acceptance.service-boundaries-missing'],
  ]) for (const value of ['', 'TBD', '<fill in>']) await t.test(`${field}: ${value || '(empty)'}`, () => {
    const body = serviceEvidence.replace(new RegExp(`^${field}:.*$`, 'm'), `${field}: ${value}`)
    assert(inspectAcceptance({ body }).errors.includes(code))
  })
})

test('service entry points name the application surface, not a unit or fake runtime', async t => {
  for (const entry of ['unit tests', 'fake HTTP', 'API', 'API —', 'API — pending', 'Worker: <path>', 'CLI TBD']) {
    await t.test(entry, () => {
      const body = serviceEvidence.replace(/^Entry points:.*$/m, `Entry points: ${entry}`)
      assert(inspectAcceptance({ body }).errors.includes('acceptance.service-entry-points-missing'))
    })
  }
  assert(inspectAcceptance({ body: serviceEvidence.replace('Runtime: service', 'Runtime: service-adapter') }).errors.includes('acceptance.runtime-missing'))
})

test('service runtime needs a report link even when item counts or screenshots are present', async t => {
  for (const replacement of ['', 'Evidence: pending', screenshot]) await t.test(replacement || 'counts only', () => {
    const body = serviceEvidence.replace(/^Evidence:.*$/m, replacement)
    assert(inspectAcceptance({ body }).errors.includes('acceptance.service-report-missing'))
  })
  assert.equal(inspectAcceptance({ body: serviceEvidence.replace(/^Items:.*$/m, '') }).status, 'pass')
})

test('an image inside Evidence is not a service runtime report', async t => {
  for (const image of [
    '![Only screenshot](https://example.test/screenshot.png)',
    '![Only screenshot](https://github.com/user-attachments/assets/example-capture)',
    '<img src="https://example.test/screenshot.png">',
    '[Only screenshot](https://example.test/screenshot.png)',
    'https://example.test/screenshot.webp?download=1',
  ]) await t.test(image, () => {
    const body = serviceEvidence.replace(/^Evidence:.*$/m, `Evidence: ${image}`)
    assert(inspectAcceptance({ body }).errors.includes('acceptance.service-report-missing'))
    const withReport = body.replace(`Evidence: ${image}`, `Evidence: ${image} [Runtime report](https://example.test/reports/runtime)`)
    assert.equal(inspectAcceptance({ body: withReport }).status, 'pass')
    const legacy = body.replace('Runtime: service', 'Runtime: device').replace(/^Items:.*$/m, '')
    assert.equal(inspectAcceptance({ body: legacy }).status, 'pass')
  })
})

test('service fields in examples or comments do not satisfy declaration requirements', () => {
  const body = serviceEvidence.replace(/^Environment:.*$/m, line => `<!-- ${line} -->`)
    .replace(/^Boundaries:.*$/m, line => `\`\`\`text\n${line}\n\`\`\``)
  const errors = inspectAcceptance({ body }).errors
  assert(errors.includes('acceptance.service-environment-missing'))
  assert(errors.includes('acceptance.service-boundaries-missing'))
})

test('service evidence keeps the scripted model, exact revision, fixtures and UI requirements', () => {
  for (const [before, after, code] of [
    ['Model: scripted (fake LiteLLM)', 'Model: live', 'acceptance.scripted-model-missing'],
    ['Commit: 679022e02d24c445bcf23235e1e68ff757830d84', 'Commit: 679022e', 'acceptance.commit-missing'],
    ['Fixtures: tool-then-text.jsonl', 'Fixtures: pending', 'acceptance.fixture-missing'],
  ]) assert(inspectAcceptance({ body: serviceEvidence.replace(before, after) }).errors.includes(code))
  const files = ['app/tasks/page.tsx']
  assert(inspectAcceptance({ body: serviceEvidence, files }).errors.includes('acceptance.screenshot-missing'))
  assert.equal(inspectAcceptance({ body: `${serviceEvidence}\n${screenshot}`, files }).status, 'pass')
})

test('legacy runtime declarations do not acquire service-only fields', () => {
  for (const runtime of ['E2B', 'device', 'both', '设备', '都有']) {
    assert.equal(inspectAcceptance({ body: evidence.replace('Runtime: device', `Runtime: ${runtime}`) }).status, 'pass')
  }
})
