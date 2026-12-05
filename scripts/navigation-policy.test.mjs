import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { uiExists, unverifiable } from './official-ui-tree.mjs'
import test from 'node:test'
import { auditNavigation, auditRepository, navigationAllowlist, navigationModules, staleAllowances } from './navigation-policy.mjs'

const rules = (source, file = 'components/example.tsx') => auditNavigation(file, source).map(d => d.rule)

test('nothing in the app writes history or builds a workspace address outside the navigation modules', () => {
  assert.deepEqual(auditRepository().map(d => `${d.file}:${d.line}:${d.column} ${d.rule}`), [])
})

test('the repository audit checks real renderer directories after the layer split', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'mikka-navigation-policy-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: fixture })
    for (const [file, contents] of Object.entries({
      'core/renderer/start-page.tsx': 'window.history.pushState(null, "", url)',
      'features/threads/new-entry.tsx': 'router.push("/settings")',
      'routes/tasks.tsx': 'const href = `/?issue=${id}`',
      'shared/navigate.test.harness.tsx': 'window.history.pushState(null, "", url)',
      'ui/thread-link.tsx': 'goTo({ mainThread: id })',
    })) {
      const location = join(fixture, '.hosted-ui', file)
      mkdirSync(dirname(location), { recursive: true })
      writeFileSync(location, contents)
    }
    const module = new URL('./navigation-policy.mjs', import.meta.url).href
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { auditRepository } from ${JSON.stringify(module)}
      const findings = auditRepository().map(({ file, rule }) => [file, rule]).sort()
      console.log(JSON.stringify(findings))
    `], { cwd: fixture, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(output), [
      ['core/renderer/start-page.tsx', 'navigation/history'],
      ['features/threads/new-entry.tsx', 'navigation/router'],
      ['routes/tasks.tsx', 'navigation/address'],
    ])
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('every allowance exists, says why, and is no larger than the file needs', () => {
  for (const file of navigationModules) assert.ok(unverifiable(file) || uiExists(file), file)
  for (const [file, entries] of Object.entries(navigationAllowlist)) {
    assert.ok(unverifiable(file) || uiExists(file), file)
    for (const { reason } of Object.values(entries)) assert.ok(reason.length > 10, file)
  }
  assert.deepEqual(staleAllowances(), [])
})

test('direct history writes, router moves and hand-built addresses fail', () => {
  assert.deepEqual(rules("window.history.pushState(null, '', url)"), ['navigation/history'])
  assert.deepEqual(rules('history.replaceState(state, "", next)'), ['navigation/history'])
  assert.deepEqual(rules("router.push('/settings')"), ['navigation/router'])
  assert.deepEqual(rules('const href = `/?issue=${id}`'), ['navigation/address'])
  assert.deepEqual(rules("url.searchParams.set('bot', id)"), ['navigation/address'])
  assert.deepEqual(rules("const href = '/?threads=all'"), ['navigation/address'])
  assert.deepEqual(rules("url.searchParams.set('threads', id)"), ['navigation/address'])
  assert.deepEqual(rules("<Link href=\"/?section=artifacts\" />"), ['navigation/address'])
  assert.deepEqual(rules("url.searchParams.set('section', 'all-issues')"), ['navigation/address'])
  assert.deepEqual(rules('const href = `/?team=${id}`'), ['navigation/address'])
  assert.deepEqual(rules('const href = `/?ref=1&project=${id}`'), ['navigation/address'])
  assert.deepEqual(rules("const href = '/?group=' + id"), ['navigation/address'])
  assert.deepEqual(rules("url.searchParams.set('artifact', id)"), ['navigation/address'])
})

test('the same keys in Settings and API links pass', () => {
  assert.deepEqual(rules('const href = `/settings/teams?workspace=${w}&team=${id}`'), [])
  assert.deepEqual(rules('await request(`/api/factory/tasks/${id}/approval?artifact=${name}`)'), [])
})

test('the navigation module itself, comments and Settings sections pass', () => {
  assert.deepEqual(rules("window.history.pushState(null, '', url)", 'components/workspace/workspace-navigation.ts'), [])
  assert.deepEqual(rules('// opens /?issue=<id>\n/** e.g. ?bot=<id> */\nconst a = 1'), [])
  assert.deepEqual(rules("const href = '/settings?section=models'"), [])
  assert.deepEqual(rules("const href = 'https://example.com/?issue=1'"), ['navigation/address'])
})

test('an allowance covers exactly its count', () => {
  const file = 'components/plugins/connected-apps.tsx'
  assert.deepEqual(rules('history.replaceState(null, "", url)', file), [])
  assert.deepEqual(rules('history.replaceState(null, "", url); history.pushState(null, "", url)', file), ['navigation/history'])
})
