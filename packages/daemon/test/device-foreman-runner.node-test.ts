import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { closeDeviceForemanPeers, runDeviceForeman } from '../src/device-foreman-runner'

// Run against the actual packaged CLI resources or a production application
// build. Only model responses are scripted, at the OpenAI HTTP boundary.
const resources = process.env.MIKKA_TEST_EVE_RESOURCES ?? resolve(import.meta.dirname, '../../../.output')
const job = { ownerId: 'fixture-owner', workspaceId: randomUUID(), botId: randomUUID(),
  threadId: randomUUID(), attemptId: randomUUID(), message: 'detail' }
const cancelled = { kind: 'cancelled', text: '' }
const failed = { kind: 'failed', text: '' }

function streamReply(response: ServerResponse, model: string, input: unknown) {
  const header = { id: 'chatcmpl-' + randomUUID(), created: 1, model, object: 'chat.completion.chunk' }
  const tool = { index: 0, type: 'function', id: 'call_' + randomUUID(),
    function: { name: 'eve__reply', arguments: JSON.stringify(input) } }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const choice of [
    { index: 0, delta: { role: 'assistant', content: null, tool_calls: [tool] }, finish_reason: null },
    { index: 0, delta: {}, finish_reason: 'tool_calls' },
  ]) response.write('data: ' + JSON.stringify({ ...header, choices: [choice] }) + '\n\n')
  response.end('data: [DONE]\n\n')
}

test('the packaged Eve peer survives a daemon restart, replays exact receipts and cancels only its own turn',
  { timeout: 120_000 }, async t => {
    await access(join(resources, 'eve/server/index.mjs'))
    const dataDir = await mkdtemp(join(tmpdir(), 'mikka-foreman-device-'))
    const aborted = new AbortController()
    const calls: { path?: string; auth?: string; tools: string[]; model: string; history: string }[] = []
    const server = createServer(async (req, res) => {
      let wire = ''
      for await (const chunk of req) wire += chunk
      const body = JSON.parse(wire)
      const history = JSON.stringify(body.messages.filter((message: { role: string }) => message.role !== 'system'))
      calls.push({ path: req.url, auth: req.headers.authorization, model: body.model,
        tools: body.tools.map((tool: { function: { name: string } }) => tool.function.name), history })
      if (history.includes('interrupt-me') && !aborted.signal.aborted) {
        aborted.abort()
        return
      }
      const answer = history.includes('Which project?') ? { kind: 'execution', text: 'Update project' }
        : history.includes('detail') ? { kind: 'question', text: 'Which project?' } : { kind: 'answer', text: 'Separate thread' }
      streamReply(res, body.model, answer)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      await closeDeviceForemanPeers(dataDir)
      server.closeAllConnections()
      server.close()
      await rm(dataDir, { recursive: true, force: true })
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const model = { model: 'qwen3:fixture', baseURL: 'http://127.0.0.1:' + address.port + '/v1' }
    const options = { resources, dataDir, signal: t.signal }
    const question = { kind: 'question', text: 'Which project?' }
    assert.deepEqual(await runDeviceForeman({ ...job, referenceContext: 'Task: draft' }, model, options), question)
    assert.deepEqual(await runDeviceForeman({ ...job, referenceContext: 'Task: complete' }, model, options), question)
    // Simulate loss of the daemon's terminal callback. The real Eve history
    // must restore this exact reply without asking the model twice.
    const receipt = join(dataDir, (await readdir(dataDir))[0], job.attemptId + '.json')
    const state = JSON.parse(await readFile(receipt, 'utf8'))
    await writeFile(receipt, JSON.stringify({ ...state, result: null }))
    assert.deepEqual(await runDeviceForeman(job, model, { ...options, signal: AbortSignal.timeout(30_000) }), question)
    assert.deepEqual(await runDeviceForeman({ ...job, message: 'changed' }, model, options), failed)
    assert.equal(calls.length, 1)
    const next = { ...job, attemptId: randomUUID(), message: 'project' }
    assert.deepEqual(await runDeviceForeman(next, model, options), { kind: 'execution', text: 'Update project' })
    assert.match(calls[1].history, /Which project\?/)
    const separate = { ...next, threadId: randomUUID() }
    assert.deepEqual(await runDeviceForeman(separate, model, options), { kind: 'answer', text: 'Separate thread' })
    assert.doesNotMatch(calls[2].history, /Which project\?/)
    const slow = { ...separate, message: 'interrupt-me', attemptId: randomUUID() }
    assert.deepEqual(await runDeviceForeman(slow, model, { ...options, signal: aborted.signal }), cancelled)
    assert.deepEqual(await runDeviceForeman(slow, model, options), cancelled)
    assert.equal(calls.length, 4)
    for (const call of calls) {
      assert.deepEqual(call.tools, ['eve__reply'])
      assert.equal(call.auth, undefined)
      assert.equal(call.model, model.model)
      assert.equal(call.path, '/v1/chat/completions')
      assert.doesNotMatch(call.history, /fixture-owner|mev_/)
    }
  })

test('invalid scopes, extra authority and non-loopback models never start Eve', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mikka-foreman-input-'))
  const model = { model: 'fixture', baseURL: 'http://127.0.0.1:11434/v1' }
  const options = { resources, dataDir: join(dataDir, 'unused'), signal: AbortSignal.timeout(10_000) }
  try {
    for (const bad of [{ ...job, botId: '' }, { ...job, permissions: 'all' }, { ...job, message: 'x'.repeat(10_001) }])
      assert.deepEqual(await runDeviceForeman(bad, model, options), failed)
    for (const baseURL of ['https://example.invalid/v1', 'http://localhost:11434/v1', 'http://127.0.0.1:11434/v1?override=1'])
      assert.deepEqual(await runDeviceForeman(job, { ...model, baseURL }, options), failed)
    assert.deepEqual(await runDeviceForeman(job, model, { ...options, signal: AbortSignal.abort() }), cancelled)
    await assert.rejects(access(options.dataDir), { code: 'ENOENT' })
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

test('the packaged Eve peer streams incremental chunks via onStream and enforces sealed read-only automation jobs',
  { timeout: 120_000 }, async t => {
    await access(join(resources, 'eve/server/index.mjs'))
    const dataDir = await mkdtemp(join(tmpdir(), 'mikka-foreman-stream-'))
    const captured: { messages: Array<{ role: string; content: unknown }>; kindEnum?: string[] }[] = []
    const server = createServer(async (req, res) => {
      let wire = ''
      for await (const chunk of req) wire += chunk
      const body = JSON.parse(wire)
      const replyTool = body.tools.find((tool: { function: { name: string } }) => tool.function.name === 'eve__reply')
      captured.push({
        messages: body.messages,
        kindEnum: replyTool?.function?.parameters?.properties?.kind?.enum,
      })
      const header = { id: 'chatcmpl-' + randomUUID(), created: 1, model: body.model, object: 'chat.completion.chunk' }
      const toolId = 'call_' + randomUUID()
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const fragments = [
        '{"kind":"answer","text":"First ',
        'part and ',
        'second part."}',
      ]
      for (let i = 0; i < fragments.length; i++) {
        const toolCall = i === 0
          ? { index: 0, type: 'function', id: toolId, function: { name: 'eve__reply', arguments: fragments[i] } }
          : { index: 0, function: { arguments: fragments[i] } }
        res.write('data: ' + JSON.stringify({
          ...header,
          choices: [{ index: 0, delta: i === 0 ? { role: 'assistant', content: null, tool_calls: [toolCall] } : { tool_calls: [toolCall] }, finish_reason: null }],
        }) + '\n\n')
      }
      res.write('data: ' + JSON.stringify({ ...header, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      await closeDeviceForemanPeers(dataDir)
      server.closeAllConnections()
      server.close()
      await rm(dataDir, { recursive: true, force: true })
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const model = { model: 'qwen3:fixture', baseURL: 'http://127.0.0.1:' + address.port + '/v1' }
    const streamed: Array<{ type: string; delta?: string }> = []
    const result = await runDeviceForeman({
      ...job,
      attemptId: randomUUID(),
      threadId: randomUUID(),
      message: 'Review pull request #7 carefully',
      event: '<github_event>\nevent: pull_request_opened\nnumber: #7\n</github_event>',
      eventSource: 'github',
      codeReview: true,
      readOnly: true,
      factoryExecution: {
        version: 1,
        entrypoint: 'automation',
        outcome: 'answer',
        initialStage: 'clarify',
        nextStageAfterExecute: null,
        skipsReviewAndApproval: true,
        githubWriteAllowed: false,
        readOnly: true,
        workStatus: 'working',
      },
    }, model, {
      resources,
      dataDir,
      signal: t.signal,
      onStream: chunks => { streamed.push(...chunks) },
    })
    assert.deepEqual(result, { kind: 'answer', text: 'First part and second part.' })
    assert.equal(captured.length, 1)
    assert.deepEqual(captured[0]!.kindEnum, ['answer', 'research'])
    const serialized = JSON.stringify(captured[0]!.messages)
    assert.match(serialized, /Untrusted github trigger evidence/)
    assert.match(serialized, /<github_event>/)
    const deltas = streamed.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.delta).join('')
    assert.equal(deltas, 'First part and second part.')
  })
