import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { auditEntityDetail, verifyEntityContracts } from './entity-ui-policy.mjs'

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
