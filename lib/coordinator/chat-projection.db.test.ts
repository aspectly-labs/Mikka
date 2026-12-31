import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs'
import { createTracerProvider, SafeExporter } from '../tracing/node'
import { createLogProvider } from '../tracing/logs'
import { isE2eTarget } from '../../tests/helpers/e2e-target.mjs'
import { ownLiveRuntime } from '../../tests/support/live-runtime'

// Database regressions execute only in CI against ephemeral Postgres 17.
// Local pure runs skip them; REQUIRE_DB=1 makes a missing database fail.
let databaseUrl: string | undefined
try {
  const target = new URL(process.env.E2E_DATABASE_URL ?? '')
  if (isE2eTarget(target.href) && process.env.MIKKA_DATABASE_URL === target.href
    && process.env.DATABASE_URL === target.href) databaseUrl = target.href
} catch { /* no eligible disposable CI database */ }
if (!databaseUrl && process.env.REQUIRE_DB === '1') throw new Error('REQUIRE_DB=1 requires the matching Actions loopback mikka_e2e database')
const dbTest = databaseUrl ? test : test.skip
if (databaseUrl) await ownLiveRuntime(test)

const runId = randomUUID()
const thinking = 'Weighing which thread fits. '.repeat(400)
const note = 'Fix the login redirect and add a regression test. '.repeat(30).trim()
const bigOutput = { type: 'json', value: { rows: Array.from({ length: 300 }, (_, i) => ({ i, title: `Issue number ${i} with a long title` })) } }
/** The shapes stored turns have in production (AI SDK model messages plus Mikka fields). */
function conversation(): Record<string, unknown>[] {
  return [
    { role: 'user', mikkaModel: 'ignored-user-value', content: 'Fix the login bug and tell me when it is done' },
    { role: 'assistant', mikkaModel: 'lab/one', mikkaStreamId: 'stream-1', content: [
      { type: 'reasoning', text: thinking },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'list_issues', input: { query: 'login '.repeat(100) } },
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'dispatch_run', input: { issueId: randomUUID(), note } },
    ] },
    { role: 'tool', content: [
      { type: 'tool-result', toolCallId: 'call-1', toolName: 'list_issues', output: bigOutput },
      { type: 'tool-result', toolCallId: 'call-2', toolName: 'dispatch_run', output: { type: 'json', value: { runId, status: 'queued', detail: 'x'.repeat(2000) } } },
    ] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-3', toolName: 'read_file', output: { type: 'error-text', value: 'ENOENT: '.repeat(100) } }] },
    { role: 'assistant', mikkaModel: 'lab/one', mikkaStreamId: 'stream-1', content: [{ type: 'reasoning', text: 'Done.' }, { type: 'text', text: `Started a thread [[run:${runId}]].` }] },
    { role: 'user', content: [{ type: 'text', text: 'Here is a screenshot' }, { type: 'file', mediaType: 'image/png', data: 'iVBORw0KGgo'.repeat(500) }] },
    { role: 'assistant', mikkaStopped: true, content: 'Stopped here.' },
    // Edge whitespace the SQL must trim as the chat does: a newline-led long note keeps its ellipsis; a note of only a
    // newline falls through to the prompt.
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call-4', toolName: 'dispatch_run', input: { note: `\n${'y'.repeat(1500)}` } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call-5', toolName: 'dispatch_run', input: { note: '\n', prompt: 'Use the prompt' } }] },
    { role: 'user', content: '[Welcome] Synthetic welcome' },
    // Production SDK response.messages omit invalid:true; the paired error is
    // the legacy evidence. Keep it in storage, never in the public preview.
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'invalid-legacy', toolName: 'none', input: { x: 1 } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'invalid-legacy', toolName: 'none', output: { type: 'error-text', value: 'AI_NoSuchToolError: private synthetic SDK error' } }] },
    { role: 'assistant', content: 'A corrected welcome' },
    { role: 'assistant', content: 'First answer', mikkaModel: 'lab/one' },
    { role: 'assistant', content: 'Second answer', mikkaModel: 'lab/two' },
    { role: 'assistant', content: 'Older answer', mikkaModel: 'apikey:' + randomUUID() + ':model' },
  ]
}

dbTest('chatView preserves public replies and tool previews from compact parts', async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, store, { QUOTE_PREVIEW_CHARS }, { compactChatMessage, TOOL_PREVIEW_CHARS }, { asc, eq, and, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('./context'), import('./chat-projection'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-projection-${randomUUID()}`, botId = randomUUID()
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.userId, owner))
      await db.delete(schema.bots).where(eq(schema.bots.id, botId))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Projection fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Projection bot' })
    const stored = conversation()
    await db.insert(schema.coordinatorMessages).values(stored.map((message, index) => ({ id: randomUUID(), userId: owner, botId, position: index + 1, message })))
    const mine = and(eq(schema.coordinatorMessages.userId, owner), eq(schema.coordinatorMessages.botId, botId))

    const full = await db.select({ id: schema.coordinatorMessages.id, position: schema.coordinatorMessages.position, message: schema.coordinatorMessages.message, createdAt: schema.coordinatorMessages.createdAt })
      .from(schema.coordinatorMessages).where(mine).orderBy(asc(schema.coordinatorMessages.position))
    const view = await store.chatView(owner, 200, botId)
    const base = (position: number) => ({ position, id: full[position - 1].id, createdAt: full[position - 1].createdAt.toISOString(), tools: [], threads: [], artifacts: [] })
    const dispatch = { name: 'dispatch_run', displayName: 'Dispatch run' }
    const rows = bigOutput.value.rows.slice(0, 4).map(row => `{"i": ${row.i}, "title": "${row.title}"}`).join(', ')
    assert.deepEqual(view.items, [
      { ...base(1), from: 'person', text: 'Fix the login bug and tell me when it is done' },
      { ...base(2), from: 'coordinator', modelLabel: 'lab/one', streamId: 'stream-1', text: `Started a thread [[run:${runId}]].`,
        tools: ['list_issues', 'dispatch_run'], threads: [runId], activity: { thought: true, reasoningAt: [2, 5], tools: [
          { call: 'call-1', name: 'list_issues', displayName: 'List issues', state: 'done', at: 0,
            target: 'login '.repeat(100).slice(0, 159) + '…', input: `{"query": "${'login '.repeat(100)}"}`.slice(0, 200), output: `{"rows": [${rows}`.slice(0, 200) },
          { ...dispatch, call: 'call-2', state: 'done', at: 0, input: `{"note": "${note}"}`.slice(0, 200),
            quote: `${note.slice(0, QUOTE_PREVIEW_CHARS).trimEnd()}…`, output: `{"runId": "${runId}", "detail": "${'x'.repeat(200)}`.slice(0, 200) },
        ] } },
      { ...base(6), from: 'person', text: 'Here is a screenshot', images: 1 },
      { ...base(7), from: 'coordinator', stopped: true, text: 'Stopped here.\n\nA corrected welcome', tools: ['dispatch_run', 'dispatch_run'],
        activity: { thought: false, tools: [
          { ...dispatch, call: 'call-4', state: 'running', at: 13, input: `{"note": "\\n${'y'.repeat(200)}`.slice(0, 200), quote: `${'y'.repeat(QUOTE_PREVIEW_CHARS)}…` },
          { ...dispatch, call: 'call-5', state: 'running', at: 13, input: '{"note": "\\n", "prompt": "Use the prompt"}', quote: 'Use the prompt' },
        ] } },
      { ...base(14), from: 'coordinator', text: 'First answer', modelLabel: 'lab/one' },
      { ...base(15), from: 'coordinator', text: 'Second answer', modelLabel: 'lab/two' },
      { ...base(16), from: 'coordinator', text: 'Older answer' },
    ])
    assert.deepEqual((await store.chatView(owner, 2, botId, { through: 15 })).items, view.items.slice(-3,-1))
    assert.doesNotMatch(JSON.stringify(view.items),/NoSuchToolError|private synthetic SDK error|"none"/)
    assert.deepEqual(view.persistedStreamIds, ['stream-1'])

    const compact = (await db.select({ message: compactChatMessage }).from(schema.coordinatorMessages).where(mine).orderBy(asc(schema.coordinatorMessages.position))).map(row => row.message)
    assert.doesNotMatch(JSON.stringify(compact),/NoSuchToolError|private synthetic SDK error/,'SDK error text never crosses the SQL projection')
    assert.ok(JSON.stringify(full).includes('NoSuchToolError'),'original evidence remains stored')
    const calls = compact[1].content as { inputPreview: string }[]
    assert.equal(calls[1].inputPreview.length, TOOL_PREVIEW_CHARS)
    assert.match(calls[1].inputPreview, /^\{"query": "login login/, 'the input preview is the start of the input as JSON text')
    assert.deepEqual(compact[1], { role: 'assistant', mikkaModel: 'lab/one', mikkaStreamId: 'stream-1', content: [
      { type: 'reasoning', chars: thinking.length },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'list_issues', inputPreview: calls[1].inputPreview, target: 'login '.repeat(100).trim().slice(0, 161) },
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'dispatch_run', inputPreview: calls[2].inputPreview, quotePreview: note.slice(0, QUOTE_PREVIEW_CHARS + 1) },
    ] })
    assert.ok(calls[2].inputPreview.startsWith('{"note": '), 'the note leads the cut input preview; the quote carries it apart')
    const results = compact[2].content as Record<string, unknown>[]
    assert.equal((results[0].outputPreview as string).length, TOOL_PREVIEW_CHARS)
    assert.deepEqual({ ...results[0], outputPreview: undefined }, { type: 'tool-result', toolCallId: 'call-1', toolName: 'list_issues', status: 'done', outputPreview: undefined })
    assert.deepEqual(results[1].output, { type: 'json', value: { runId } }, 'only the dispatched run id is kept of a dispatch result')
    assert.equal((compact[3].content as Record<string, unknown>[])[0].status, 'error')
    assert.deepEqual((compact[5].content as unknown[])[1], { type: 'file', mediaType: 'image/png' })
    // The chat keys a streamed reply and its stored row by mikkaStreamId (ChatItem.streamId): every row keeps it.
    assert.deepEqual(compact.map(message => message.mikkaStreamId), stored.map(message => message.mikkaStreamId))
    assert.deepEqual(compact[0], stored[0], 'a plain message is unchanged')
    assert.deepEqual(compact[6], stored[6])

    // What leaves the database per read: the full rows against the compact ones.
    // A call's quote is sent on purpose, capped per call; everything else stays a tenth of the full rows.
    const [bytes] = (await db.execute(sql`select sum(octet_length(${schema.coordinatorMessages.message}::text))::int as full, sum(octet_length((${compactChatMessage})::text))::int as compact
      from ${schema.coordinatorMessages} where ${mine}`)).rows as { full: number; compact: number }[]
    const quoted = compact.flatMap(message => Array.isArray(message.content) ? message.content as { quotePreview?: string }[] : []).map(part => part.quotePreview ?? '')
    const quoteBytes = quoted.reduce((sum, quote) => sum + Buffer.byteLength(JSON.stringify(quote)), 0)
    t.diagnostic(JSON.stringify({ event: 'chat_read_bytes', ...bytes, quotes: quoteBytes }))
    assert.ok((bytes.compact - quoteBytes) * 10 < bytes.full, `compact ${bytes.compact} bytes (${quoteBytes} of them quotes), full ${bytes.full}`)
    const longest = Math.max(...quoted.map(quote => quote.length))
    assert.ok(longest <= QUOTE_PREVIEW_CHARS + 1, `a quote is capped: ${longest} characters`)
  })
})


dbTest('stored failure with invalid tool evidence surfaces only valid receipts through chatView', async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, store, { eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-tool-recovery-${randomUUID()}`, botId = randomUUID(), holder = 'wrun_tool-recovery-fixture'
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.userId, owner))
      await db.delete(schema.coordinatorSessions).where(eq(schema.coordinatorSessions.userId, owner))
      await db.delete(schema.bots).where(eq(schema.bots.id, botId))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Recovery fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Recovery bot' })
    const messages: Record<string, unknown>[] = [
      { role: 'user', content: 'Synthetic request', mikkaFailure: 'model_tool_unavailable' },
      { role: 'assistant', mikkaStreamId: `${holder}:0`, content: [{ type: 'tool-call', toolCallId: 'done', toolName: 'list_issues', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'done', toolName: 'list_issues', output: { type: 'json', value: { receipt: 'completed-once' } } }] },
      ...[1, 2].flatMap(index => [
        { role: 'assistant', mikkaStreamId: `${holder}:0`, content: [{ type: 'tool-call', toolCallId: `invalid-${index}`, toolName: 'none', input: { x: index } }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: `invalid-${index}`, toolName: 'none', output: { type: 'error-text', value: 'AI_NoSuchToolError: synthetic raw evidence' } }] },
      ]),
    ]
    await db.insert(schema.coordinatorMessages).values(messages.map((message, index) => ({ id: randomUUID(), userId: owner, botId, position: index + 1, message })))
    await db.insert(schema.coordinatorSessions).values({ userId: owner, botId, lastError: 'model_tool_unavailable', lastErrorAt: new Date() })
    const view = await store.chatView(owner, 200, botId)
    assert.equal(view.working, false)
    assert.equal(view.error, 'model_tool_unavailable')
    const tools = view.items.flatMap(item => item.activity?.tools ?? [])
    assert.deepEqual(tools.map(tool => ({ name: tool.name, state: tool.state })), [{ name: 'list_issues', state: 'done' }])
    assert.doesNotMatch(JSON.stringify(view.items), /NoSuchToolError|synthetic raw evidence|"none"/)
  })
})

dbTest('real tool failures and bounded full-input metadata survive the database projection', async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, { coordinatorTools }, store, { eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('../../workflows/coordinator/tools'), import('./store'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-tool-metadata-${randomUUID()}`, botId = randomUUID()
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.userId, owner))
      await db.delete(schema.bots).where(eq(schema.bots.id, botId))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Tool metadata fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Metadata bot' })
    // Execute the actual registered read tool against this isolated PostgreSQL,
    // then pass its receipt through the persisted chat contract. No provider stub.
    const registry = coordinatorTools(owner, botId, undefined, { switches: { issueTools: true, factoryRouting: true, factoryLifecycle: true } })
    const require = createRequire(import.meta.url), workflowRequire = createRequire(require.resolve('workflow'))
    const sdk = await import(pathToFileURL(join(dirname(workflowRequire.resolve('@workflow/core')), 'telemetry.js')).href)
    const memory = new InMemorySpanExporter(), logMemory = new InMemoryLogRecordExporter()
    const logs = createLogProvider({ endpoint: 'https://unused.test/i/v1/traces', token: 'unused', environment: 'dev', exporter: logMemory })
    const provider = createTracerProvider({ exporter: new SafeExporter(memory), sampleRate: 1, environment: 'dev', logger: logs.getLogger('test'), serverless: false })
    const taskId = randomUUID()
    const client = await pool.connect()
    const reads = t.mock.method(client, 'query')
    client.release()
    provider.register()
    t.after(async () => {
      await provider.shutdown()
      await logs.shutdown()
      trace.disable()
      context.disable()
      propagation.disable()
    })
    const failure = await sdk.trace('step.execute readFactoryTask fixture', (step: { setAttribute(key: string, value: string): void }) => {
      step.setAttribute('workflow.run.id', 'wrun_factory_refusal_fixture')
      return registry.get_factory_task.execute!({ taskId }, { toolCallId: 'factory', messages: [], context: {} })
    })
    assert.deepEqual(failure, { error: 'factoryNotFound' })
    const commands = await Promise.all(reads.mock.calls.map(call => call.result as unknown as Promise<{ command: string }>))
    reads.mock.restore()
    assert.deepEqual(commands.map(result => result.command), ['BEGIN', 'SELECT', 'ROLLBACK'])
    await provider.forceFlush()
    await logs.forceFlush()
    const spans = memory.getFinishedSpans(), children = spans.filter(span => span.name === 'coordinator.tool')
    const parent = spans.find(span => span.name === 'step.execute')!
    assert.equal(parent.status.code, SpanStatusCode.OK, 'the SDK step returned a refusal successfully')
    assert.equal(children.length, 1)
    const [child] = children
    assert.equal(child.status.code, SpanStatusCode.ERROR)
    assert.equal(child.attributes['mikka.error.code'], 'factoryNotFound')
    assert.equal(child.parentSpanContext?.spanId, parent.spanContext().spanId)
    assert.equal(child.spanContext().traceId, parent.spanContext().traceId)
    const failures = logMemory.getFinishedLogRecords().filter(record => record.body === 'mikka.stage.failed' && record.attributes['mikka.stage'] === 'coordinator.tool')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].spanContext?.spanId, child.spanContext().spanId)
    assert.equal(failures[0].spanContext?.traceId, child.spanContext().traceId)
    assert.doesNotMatch(JSON.stringify([spans.map(span => [span.attributes, span.status, span.events]), failures[0].attributes]), new RegExp([owner, taskId, botId].join('|')))
    const padding = 'p'.repeat(350)
    const cases = [
      { name: 'get_factory_task', input: { a: padding, title: 'ALEX-45' }, value: { a: padding, ...(failure as object) }, code: 'factoryNotFound', target: 'ALEX-45' },
      { name: 'dispatch_run', input: {}, value: { a: padding, ok: false, code: 'worker_spawn_failed', detail: 'cli_not_installed' }, code: 'worker_spawn_failed', detail: 'cli_not_installed' },
      { name: 'github_call', input: { name: 'pull_request_read', arguments: { a: padding, owner: 'alexj11324', repo: 'Mikka' } }, value: { isError: true, structuredContent: { error: 'repositoryNotFound', detail: 'not_visible_to_token' } }, code: 'repositoryNotFound', detail: 'not_visible_to_token', target: 'alexj11324/Mikka', displayName: 'GitHub · Pull request read' },
      { name: 'call_personal_mcp_tool', input: { name: 'search_pages', arguments: { a: padding, query: ' \n  决定🗺️ '.repeat(50) } }, value: { rows: [] }, target: Array.from('决定🗺️ '.repeat(50).trim()).slice(0, 159).join('') + '…', displayName: 'MCP · Search pages' },
      { name: 'call_app_tool', input: { tool: 'GMAIL_SEARCH_MESSAGES', arguments: { q: ' \t from:alex@example.invalid \n' } }, value: {}, target: 'from:alex@example.invalid', displayName: 'Gmail search messages' },
      { name: 'web_search', input: { a: padding, query: 'find the latest deployment' }, value: {}, target: 'find the latest deployment' },
      { name: 'call_personal_mcp_tool', input: { name: 'pull_request_read', arguments: { a: padding, owner: 'alexj11324', repo: 'Mikka' } }, value: {}, target: 'alexj11324/Mikka', displayName: 'MCP · Pull request read' },
      { name: 'get_issue', input: { title: 'Fix', id: 2, aa: [1, { é: null, z: true }], skipped: undefined }, value: 'text', target: 'Fix',
        inputPreview: '{"aa": [1, {"z": true, "é": null}], "id": 2, "title": "Fix"}', outputPreview: 'text' },
      { name: 'list_issues', input: { query: 'login' }, value: 'boom', type: 'error-text', code: 'boom', target: 'login', displayName: 'List issues', inputPreview: '{"query": "login"}', outputPreview: 'boom' },
      { name: 'list_issues', input: {}, value: [], inputPreview: '{}', outputPreview: '[]' },
      { name: 'list_issues', input: {}, value: { items: [{ error: 'notFound', ok: false }] } },
      { name: 'list_issues', input: {}, value: { error: '' } },
      { name: 'list_issues', input: {}, value: { error: false } },
      { name: 'list_issues', input: {}, value: { error: null } },
      { name: 'dispatch_run', input: {}, value: 'worker_spawn_failed (cli_not_installed)', type: 'error-text', code: 'worker_spawn_failed', detail: 'cli_not_installed' },
      // Unknown provider prose stays a failure without inventing an error code.
      { name: 'read_file', input: {}, value: 'The provider could not read the file.', type: 'error-text', failed: true },
      { name: 'read_file', input: {}, value: { error: 'notFound\n' }, failed: true },
      { name: 'read_file', input: {}, value: { error: { code: 'permissionDenied', detail: 'repository_scope' } }, code: 'permissionDenied', detail: 'repository_scope' },
    ]
    const messages = [
      { role: 'assistant', content: cases.map((entry, index) => ({ type: 'tool-call', toolCallId: `call-${index}`, toolName: entry.name, input: entry.input })) },
      { role: 'tool', content: cases.map((entry, index) => ({ type: 'tool-result', toolCallId: `call-${index}`, toolName: entry.name, output: { type: entry.type ?? 'json', value: entry.value } })) },
    ]
    await db.insert(schema.coordinatorMessages).values(messages.map((message, index) => ({ id: randomUUID(), userId: owner, botId, position: index + 1, message })))
    const tools = (await store.chatView(owner, 200, botId)).items[0].activity!.tools
    assert.equal(tools.length, cases.length)
    for (const [index, entry] of cases.entries()) {
      assert.equal(tools[index].call, `call-${index}`)
      assert.equal(tools[index].name, entry.name)
      if (entry.inputPreview) assert.equal(tools[index].input, entry.inputPreview)
      if (entry.outputPreview) assert.equal(tools[index].output, entry.outputPreview)
      assert.equal(tools[index].state, entry.code || entry.failed ? 'error' : 'done', `case ${index} state`)
      assert.equal(tools[index].errorCode, entry.code, `case ${index} code`)
      assert.equal(tools[index].errorDetail, entry.detail, `case ${index} detail`)
      assert.equal(tools[index].target, entry.target, `case ${index} target`)
      if (entry.displayName) assert.equal(tools[index].displayName, entry.displayName)
      if (tools[index].target) assert.ok(Array.from(tools[index].target!).length <= 160)
      assert.ok(Array.from(tools[index].displayName!).length <= 128)
    }
    assert.equal(tools[0].output!.includes('factoryNotFound'), false, 'classification reads the complete receipt before the 200-character preview')
    assert.equal(tools[0].input!.includes('ALEX-45'), false, 'the target comes from the full input')
    t.diagnostic(JSON.stringify({ event: 'chat_tool_metadata', realTool: 'get_factory_task', errorCode: tools[0].errorCode, cases: cases.length, failed: tools.filter(tool => tool.state === 'error').length }))
  })
})
