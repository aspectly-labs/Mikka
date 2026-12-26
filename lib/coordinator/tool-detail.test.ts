import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { jsonbText } from './context'
import { previewFields, toolCitations } from './tool-detail'

const RUN = '2b2ff606-ecb7-4b11-a211-0000000000c3'
const TASK = '0a5c49d1-0d4d-489c-8f9e-0000000000a1'
const BOT = '3c3aa707-0000-4c22-b322-0000000000d4'
/** A preview as the chat gets it: jsonb's key order (shorter keys first), cut at 200 characters. */
const cut = (value: unknown) => jsonbText(value).slice(0, 200)

test('tool previews bundle for the browser without importing server message signing', async () => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL('../../', import.meta.url)),
    entryPoints: [fileURLToPath(new URL('./tool-detail.ts', import.meta.url))],
    bundle: true, platform: 'browser', format: 'esm', treeShaking: false,
    write: false, metafile: true, logLevel: 'silent',
  })
  assert.ok(result.outputFiles[0].text.length > 0)
  assert.doesNotMatch(Object.keys(result.metafile.inputs).join('\n'), /coordinator\/(?:context|message-safety)\.ts/)
})

test('a preview cut at 200 characters still gives its whole leading fields', () => {
  assert.deepEqual(previewFields(`{"limit": 5, "query": "login", "note": "${'x'.repeat(300)}`), { limit: 5, query: 'login', note: `${'x'.repeat(300)}…` })
  assert.deepEqual(previewFields('not json'), {})
  assert.deepEqual(previewFields('[1, 2]'), { items: [1, 2] })
})

test('a stored call names the task or thread it read as a citation, so the chat loads its chip; a failed call names none', () => {
  assert.deepEqual(toolCitations({ name: 'get_issue', state: 'done', input: '{"identifier": "ALEX-45"}', output: `{"id": "${TASK}"}` }), [`[[issue:${TASK}]]`])
  assert.deepEqual(toolCitations({ name: 'get_run', state: 'done', input: `{"runId": "${RUN}"}` }), [`[[run:${RUN}]]`])
  assert.deepEqual(toolCitations({ name: 'get_issue', state: 'error', input: `{"issueId": "${TASK}"}` }), [])
  assert.deepEqual(toolCitations({ name: 'read_file', state: 'done', input: '{"path": "a.ts"}' }), [])
})

test('writes prefer the returned issue, reads prefer the requested object and thread messages only cite their input', () => {
  const input = cut({ issueId: TASK, runId: RUN, instruction: 'x'.repeat(300) })
  const output = cut({ id: BOT, runId: BOT })
  assert.deepEqual(toolCitations({ name: 'create_issue', state: 'done', input, output }), [`[[issue:${BOT}]]`])
  assert.deepEqual(toolCitations({ name: 'update_issue', state: 'done', input }), [`[[issue:${TASK}]]`])
  assert.deepEqual(toolCitations({ name: 'list_runs', state: 'done', input, output }), [`[[run:${RUN}]]`])
  assert.deepEqual(toolCitations({ name: 'send_to_run', state: 'done', input, output }), [`[[run:${RUN}]]`])
  assert.deepEqual(toolCitations({ name: 'stop_run', state: 'done', output }), [])
  assert.deepEqual(toolCitations({ name: 'dispatch_run', state: 'done', input, output }), [])
})

test('citations exclude incomplete calls, opaque ids, UUIDs in prose and unrelated fields', () => {
  const input = cut({ id: 'C01234ABCDE', runId: `path/${RUN}`, botId: BOT, note: TASK })
  assert.deepEqual(toolCitations({ name: 'get_run', state: 'done', input }), [])
  assert.deepEqual(toolCitations({ name: 'get_run', state: 'running', input: cut({ id: RUN }) }), [])
  assert.deepEqual(toolCitations({ name: 'stop_run', state: 'done', input: cut({ threadId: ` ${RUN} ` }) }), [`[[run:${RUN}]]`])
})
