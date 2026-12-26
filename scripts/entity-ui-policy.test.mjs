import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { auditEntityDetail, entityContracts, verifyEntityContracts } from './entity-ui-policy.mjs'

const readRepoFile = file => readFileSync(file, 'utf8')

test('new public or native entity detail must register, including named re-exports', () => {
  for (const file of ['components/account/widget.tsx', 'apps/mobile/features/example/editor.tsx']) {
    for (const source of ['export function OrderDetail() {}', 'export const InvoiceDetailPanel = () => null', "export { Editor as OrderDetail } from './editor'"]) {
      assert.equal(auditEntityDetail(file, source)[0].rule, 'entity/detail-source')
    }
  }
  assert.deepEqual(auditEntityDetail('components/mock.test.tsx', 'export function MockDetail() {}'), [])
  assert.deepEqual(auditEntityDetail('components/example.tsx', 'export type OrderDetail = object'), [])
})
test('a parallel task controller fails even when it is not exported', () => {
  assert.equal(auditEntityDetail('components/entries/board.tsx', 'function TaskDetailController() {}')[0].rule, 'entity/detail-source')
})
test('the manifest resolves actual value exports and catches an erased command', () => {
  assert.deepEqual(verifyEntityContracts(readRepoFile), [])
  const missing = verifyEntityContracts(file => file === 'app/actions/issues.ts' ? 'export type saveIssue = never' : readRepoFile(file))
  assert.ok(missing.some(d => d.message.includes('saveIssue')))
})

test('unregistered entity detail routes and controllers cannot bypass registration', () => {
  assert.equal(auditEntityDetail('apps/mobile/app/invoice/[slug].tsx', 'export default function Screen() {}')[0].rule, 'entity/native-detail-route')
  assert.equal(auditEntityDetail('hooks/use-detail.ts', 'export function useTaskPanelController() {}')[0].rule, 'entity/detail-source')
  assert.equal(auditEntityDetail('lib/task-flow.ts', 'function TaskDetailController() {}')[0].rule, 'entity/detail-source')
})

test('Inbox, Factory question and composer hooks stay in the frontend', () => {
  assert.deepEqual(verifyEntityContracts(readRepoFile), [])
  for (const [file, source] of [
    ['components/workspace/inbox-counter.tsx', 'function useInboxCount() {}'],
    ['hooks/use-other-questions.ts', 'export function useFactoryQuestions() {}'],
    ['hooks/use-other-questions.ts', 'export function factoryQuestionsVersion() {}'],
    ['components/slots/composer-clone.tsx', "export { useChatComposer } from '@/hooks/use-chat-composer'"],
  ]) {
    const diagnostics = auditEntityDetail(file, source)
    assert.equal(diagnostics[0]?.rule, 'entity/shared-hook-owner', file)
  }
})

test('lint checks entity exports and client actions in the same report', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'mikka-entity-policy-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet'], { cwd })
  const files = new Set()
  for (const { sources } of entityContracts) {
    for (const [file, ...names] of sources) {
      files.add(file)
      mkdirSync(dirname(join(cwd, file)), { recursive: true })
      for (const name of names) appendFileSync(join(cwd, file), `export function ${name}() {}\n`)
    }
  }
  const screen = 'apps/frontend/src/example.tsx'
  mkdirSync(dirname(join(cwd, screen)), { recursive: true })
  writeFileSync(join(cwd, screen), '<Button onClick={save} />')
  function lint(status) {
    const script = fileURLToPath(new URL('./lint-ui.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [script, '--json'], { cwd, encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, status, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  const valid = lint(0)
  assert.equal(valid.errors, 0)
  assert.equal(valid.clientInteractionFiles, 1)

  const issues = join(cwd, 'app/actions/issues.ts')
  writeFileSync(issues, readFileSync(issues, 'utf8').replace('export function saveIssue', 'function saveIssue'))
  const missing = lint(1)
  assert.ok(missing.diagnostics.some(d => d.rule === 'entity/contract-export' && d.message.includes('saveIssue')))

  writeFileSync(join(cwd, screen), '<Button onClick={() => {}} />')
  for (const file of files) unlinkSync(join(cwd, file))
  const { diagnostics } = lint(1)
  assert.ok(diagnostics.some(d => d.file === screen && d.rule === 'interaction/no-placeholder-action'))
  assert.deepEqual(new Set(diagnostics.filter(d => d.rule === 'entity/contract-export').map(d => d.file)), files)
})
