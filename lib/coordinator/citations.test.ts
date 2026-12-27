import { test } from 'node:test'
import assert from 'node:assert/strict'
import { threadTitle } from '../short-title'
import { citedIds, namedCitations, splitCitations, type CitationSource } from './citations'

const ISSUE = '3f6c1a52-8d0e-4b7a-9c3e-1f2a3b4c5d6e'
const RUN = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

test('splitCitations keeps text and citations in order', () => {
  assert.deepEqual(splitCitations(`Dispatched [[run:${RUN}]] for [[issue:${ISSUE}]].`), [
    { type: 'text', text: 'Dispatched ' },
    { type: 'citation', kind: 'run', id: RUN, raw: `[[run:${RUN}]]` },
    { type: 'text', text: ' for ' },
    { type: 'citation', kind: 'issue', id: ISSUE, raw: `[[issue:${ISSUE}]]` },
    { type: 'text', text: '.' },
  ])
})

test('splitCitations reads a bare id as a citation of either kind', () => {
  assert.deepEqual(splitCitations(`Run ${RUN.toUpperCase()} is queued`), [
    { type: 'text', text: 'Run ' },
    { type: 'citation', kind: null, id: RUN, raw: RUN.toUpperCase() },
    { type: 'text', text: ' is queued' },
  ])
  assert.deepEqual(splitCitations('nothing cited'), [{ type: 'text', text: 'nothing cited' }])
})

test('citedIds looks bare ids up as both issues and runs', () => {
  assert.deepEqual(citedIds([`[[issue:${ISSUE}]] and ${RUN}`, `[[run:${RUN}]]`]), { issueIds: [ISSUE, RUN], runIds: [RUN] })
})

test('splitCitations reads Markdown links and bare URLs as web sources', () => {
  assert.deepEqual(splitCitations('PR 在 [Mikka#28](https://github.com/alexj11324/Mikka/pull/28)，文档见 https://stencil.so/tern。'), [
    { type: 'text', text: 'PR 在 ' },
    { type: 'link', url: 'https://github.com/alexj11324/Mikka/pull/28', label: 'Mikka#28', raw: '[Mikka#28](https://github.com/alexj11324/Mikka/pull/28)' },
    { type: 'text', text: '，文档见 ' },
    { type: 'link', url: 'https://stencil.so/tern', label: null, raw: 'https://stencil.so/tern' },
    { type: 'text', text: '。' },
  ])
  assert.deepEqual(splitCitations(`see https://example.com/runs/${RUN}.`), [
    { type: 'text', text: 'see ' },
    { type: 'link', url: `https://example.com/runs/${RUN}`, label: null, raw: `https://example.com/runs/${RUN}` },
    { type: 'text', text: '.' },
  ])
  assert.deepEqual(citedIds([`https://example.com/runs/${RUN}`]), { issueIds: [], runIds: [] })
})

test('namedCitations writes cited threads and tasks as their names for a preview', () => {
  const sources: Record<string, CitationSource> = {
    [RUN]: { kind: 'run', id: RUN, agentName: 'Mikka Backend', harness: 'codex', status: 'running', issue: null, name: '修复 daemon 重连', summary: null, steps: 0, createdAt: '2026-11-01T00:00:00.000Z', finishedAt: null },
    [ISSUE]: { kind: 'issue', id: ISSUE, number: 12, identifier: 'MIK-12', title: '看板横向滚动', status: 'todo', priority: 'normal' },
  }
  assert.equal(namedCitations(`线程在这里：${RUN}`, sources), '线程在这里：修复 daemon 重连')
  assert.equal(namedCitations(`任务 [[issue:${ISSUE}]]，线程 [[run:${RUN}]]`, sources), '任务 看板横向滚动，线程 修复 daemon 重连')
  const hidden = '00000000-0000-4000-8000-000000000000'
  assert.equal(namedCitations(`看 [PR](https://github.com/a/b/pull/1)，${hidden} 不可见`, sources), '看 [PR](https://github.com/a/b/pull/1)， 不可见')
  assert.equal(namedCitations(`[[issue:${RUN}]]`, sources), '')
  assert.equal(namedCitations(`root = RunChip("${RUN}")`, sources), `root = RunChip("${RUN}")`)
})

// A conversation is always named by its own bounded short title (decision 2026-11-13-1405); the task's title is the task's.
const LONG_CJK = '修复登录后的工作区前缀和查询参数丢失问题并补充回归测试覆盖所有入口'
const LONG_LATIN = 'Fix the workspace prefix and query parameters that are lost after sign in and add regression tests'

test('threadTitle is the conversation\'s own bounded short title: stored title, else what it was asked, else its task\'s title', () => {
  const task = { id: ISSUE, number: 12, identifier: 'MIK-12', title: LONG_CJK }
  assert.equal(threadTitle({ title: '回调参数排查', name: 'Speed up the home page', issue: task }), '回调参数排查', 'its stored title wins')
  assert.equal(threadTitle({ name: 'Speed up the home page', issue: task }), 'Speed up the home page', 'then what it was asked, never the task\'s title')
  assert.equal(threadTitle({ name: '', issue: task }), '修复登录后的工作区前缀和', 'an empty prompt falls back to the task\'s title, bounded')
  assert.equal(threadTitle({ name: 'Check the logs', issue: null }), 'Check the logs', 'a standalone run')
  assert.equal(threadTitle({ name: LONG_CJK, issue: null }), '修复登录后的工作区前缀和', 'long CJK: 12 characters')
  assert.equal([...threadTitle({ name: LONG_CJK, issue: null })].length, 12)
  assert.equal(threadTitle({ name: LONG_LATIN, issue: null }), 'Fix the workspace prefix and query', 'long Latin: 6 words')
  assert.ok(threadTitle({ name: 'x'.repeat(200), issue: null }).length <= 60, '60 characters at most')
  assert.equal(threadTitle({ name: `${'修'.repeat(59)}…`, issue: null }), '修'.repeat(12), 'an already cut name is bounded again, without its ellipsis')
})

test('the bounded fallback never ends inside a word', () => {
  assert.equal(threadTitle({ name: '排查登录回调里丢失的 workspace 前缀和查询参数', issue: null }), '排查登录回调里丢失的', 'a Latin word that does not fit is left out whole')
  assert.equal(threadTitle({ name: '升级 Next 到 16 并修复构建', issue: null }), '升级 Next 到 16', '12 characters, cut between words')
  assert.equal(threadTitle({ name: `Fix ${'a'.repeat(30)} ${'b'.repeat(40)} now`, issue: null }), `Fix ${'a'.repeat(30)}`, '60 characters, without half of the next word')
  assert.equal(threadTitle({ name: 'x'.repeat(200), issue: null }), 'x'.repeat(60), 'one unbroken word is still held to 60')
})
