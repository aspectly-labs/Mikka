import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as Y from 'yjs'
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import { readIssueContent } from './issue-document-seed'
import { issueEditorSchemaSpec, readableIssueContentOnServer, serverIssueSchema } from './issue-editor-schema-snapshot'

const readableIssueContent = (content: unknown, issueId?: string) => readableIssueContentOnServer(content, issueId)

const nested = (depth: number) => { let node: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'deep' }] }; for (let i = 0; i < depth; i++) node = { type: 'blockquote', content: [node] }; return { type: 'doc', content: [node] } }

test('invalid content opens read-only, warning once per issue without leaking content', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  for (const content of [null, undefined, 'text', 42, [], {}, { type: 'paragraph' }, { type: 'doc', content: [{ type: 'mystery' }] }, { type: 'doc', content: [{ type: 'text', text: 'loose' }] }])
    assert.equal(readableIssueContent(content, 'issue-a'), null)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(String(warn.mock.calls[0].arguments[0]), /issue-a/)
  assert.doesNotMatch(String(warn.mock.calls[0].arguments[0]), /loose|mystery/)
  readableIssueContent(null, 'issue-b')
  assert.equal(warn.mock.callCount(), 2)
})

test('the editor schema preserves valid content', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const doc = { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
    { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done', marks: [{ type: 'bold' }] }] }] }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Keep' }] },
  ] }
  const back = readableIssueContent(doc, 'issue-c')
  assert.ok(back?.content)
  assert.deepEqual(back.content.map(node => node.type), ['heading', 'taskList', 'paragraph'])
  assert.match(JSON.stringify(back), /"Keep"/)
  assert.match(JSON.stringify(back), /"Done"/)
  assert.equal(warn.mock.callCount(), 0)
})

test('an empty text node is dropped and the rest of the document is kept', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '' }, { type: 'text', text: 'kept' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'second' }] }] }
  assert.deepEqual(readableIssueContent(doc), { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'kept' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'second' }] }] })
  assert.equal(warn.mock.callCount(), 0)
})

test('an empty doc stays editable rather than read-only', () => {
  assert.ok(readableIssueContent({ type: 'doc', content: [] }, 'issue-empty'))
  assert.ok(readableIssueContent({ type: 'doc' }, 'issue-empty'))
})

test('a 3000-deep blockquote nest is refused without throwing', (t) => {
  t.mock.method(console, 'warn', () => {})
  assert.doesNotThrow(() => readableIssueContent(nested(3000), 'issue-deep'))
  assert.equal(readableIssueContent(nested(3000), 'issue-deep'), null)
})

test('invalid document warnings dedupe until the oldest of 200 issue IDs is evicted', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const warnFor = (id: string) => assert.equal(readableIssueContentOnServer(null, `eviction-${id}`), null)
  warnFor('oldest')
  for (let i = 1; i < 200; i++) warnFor(String(i))
  assert.equal(warn.mock.callCount(), 200)

  warnFor('oldest')
  assert.equal(warn.mock.callCount(), 200)
  warnFor('newest')
  assert.equal(warn.mock.callCount(), 201)
  warnFor('newest')
  assert.equal(warn.mock.callCount(), 201)

  warnFor('oldest')
  assert.equal(warn.mock.callCount(), 202)
  assert.deepEqual(warn.mock.calls[201].arguments, ['Issue eviction-oldest has invalid content; opened read-only'])
})

test('task creation validates content with the server schema snapshot', () => {
  const schema = serverIssueSchema()
  assert.ok(schema.nodes.taskItem && schema.nodes.richTextOutline && schema.marks.comment)
  assert.match(readFileSync(new URL('./issue-create.ts', import.meta.url), 'utf8'), /readableIssueContent\(/)
})

test('the server schema snapshot matches its serialized spec and validates documents identically', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const snapshot = JSON.parse(readFileSync(new URL('./issue-editor-schema-spec.json', import.meta.url), 'utf8'))
  // On failure run: node --import tsx --import ./tests/support/server-only.mjs scripts/issue-editor-schema-spec.ts
  assert.deepEqual(JSON.parse(JSON.stringify(issueEditorSchemaSpec(serverIssueSchema()))), snapshot)
  for (const content of [null, { type: 'doc', content: [{ type: 'mystery' }] }, nested(3000), { type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'cell' }] }] }] }] }] }, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'u', label: 'U' } }, { type: 'text', text: 'x', marks: [{ type: 'comment', attrs: { id: 't' } }] }] }] }])
    assert.deepEqual(readableIssueContentOnServer(content), readIssueContent(serverIssueSchema(), content))
})

test('a persisted comment mark keeps the discussion anchor after a Yjs round trip', () => {
  const marks = [{ type: 'comment', attrs: { id: 't1' } }]
  const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'anchor', marks }] }] }
  const clean = readableIssueContent(content, 'task-with-comment')
  assert.ok(clean)
  const source = prosemirrorJSONToYDoc(serverIssueSchema(), clean, 'default')
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source))
    assert.deepEqual(yXmlFragmentToProsemirrorJSON(doc.getXmlFragment('default')), content)
  } finally { source.destroy(); doc.destroy() }
})

test('the editor schema accepts a description with an inline file', () => {
  const attrs = { id: '73c96916-3a07-413a-86b5-61eb6a827cb7', name: 'preview.png', size: 200, mediaType: 'image/png' }
  const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'taskFile', attrs }] }] }
  assert.deepEqual(readableIssueContentOnServer(content), content)
  assert.ok(readableIssueContent(content, 'task-with-file'))
})
