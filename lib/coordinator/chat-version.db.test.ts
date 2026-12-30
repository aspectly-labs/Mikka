import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { isE2eTarget } from '../../tests/helpers/e2e-target.mjs'
import { ownLiveRuntime } from '../../tests/support/live-runtime'
import { measured, readMetrics } from '../../tests/helpers/read-metrics'
import { writeBetweenChatReads } from '../../tests/helpers/chat-interleaving'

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

// Keep cold loading of the application graph outside these cases' 30-second
// database deadline. A timed-out parent runs cleanup while its nested cases
// are still starting; their later FK/pool errors obscure the original timeout.
const snapshotRuntime = databaseUrl ? await Promise.all([
  import('../db'), import('../db/schema'), import('./store'), import('../coordinator-events'), import('../chat-failure'), import('drizzle-orm'), import('@mikka/protocol/run-failure'),
]) : null

dbTest('full and compact chat reads use one snapshot across a concurrent inbox claim', { timeout: 30_000 }, async t => {
  const [{ createRequestDatabaseScope, db, pool, withDatabaseClient }, schema, store, { userMessageEvent }, { chatFailure }, { eq, sql }, { captureRunFailure }] = snapshotRuntime!
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-snapshot-${randomUUID()}`
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.bots).where(eq(schema.bots.ownerId, owner))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Snapshot fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    const reader = await pool.connect(), writer = await pool.connect()
    try {
      for (const kind of ['full', 'compact'] as const) await t.test(kind, async () => {
        const botId = randomUUID(), holder = `wrun_snapshot_${kind}`, eventId = randomUUID()
        await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: `Snapshot bot ${kind}` })
        await db.insert(schema.coordinatorEvents).values({ id: eventId, ...userMessageEvent(owner, 'Snapshot request', { botId }) })
        const observed = await writeBetweenChatReads(reader,
          () => withDatabaseClient(writer, async () => {
            await db.transaction(async tx => {
              await tx.insert(schema.coordinatorSessions).values({ userId: owner, botId, leaseHolder: holder, leaseUntil: new Date(Date.now() + 600_000) }).onConflictDoNothing()
              await tx.insert(schema.coordinatorMessages).values({ id: randomUUID(), userId: owner, botId, position: 1, message: { role: 'user', content: 'Snapshot request' } })
              await tx.update(schema.coordinatorEvents).set({ deliveredAt: new Date() }).where(eq(schema.coordinatorEvents.id, eventId))
            })
          }),
          () => withDatabaseClient(reader, async () => kind === 'full' ? await store.chatView(owner, 200, botId) : await store.chatVersion(owner, 200, botId)))
        assert.equal(observed.working, true, 'a pending request cannot appear failed while its claimed turn is running')
        assert.equal(observed.error, null)
        assert.equal(observed.cursor, 0, 'the state statement preceded the claim, so its messages and inbox share that snapshot')
        if ('items' in observed) {
          assert.equal(observed.items.at(-1)?.pending, true)
          assert.equal(chatFailure(observed), null, 'the mobile failure projection cannot invent an ended turn')
        }
        const current = await store.chatView(owner, 200, botId)
        assert.equal(current.cursor, 1)
        assert.equal(current.streamRunId, holder)
        assert.equal(current.working, true)
        assert.equal(chatFailure(current), null)
        const failure = captureRunFailure(new Error('model_tool_unavailable'), { runId: holder })
        await db.update(schema.coordinatorSessions).set({ leaseHolder: null, leaseUntil: null, lastError: 'model_tool_unavailable', lastErrorAt: new Date(), lastFailure: failure }).where(eq(schema.coordinatorSessions.botId, botId))
        const failedFull = await store.chatView(owner, 200, botId), failedCompact = await store.chatVersion(owner, 200, botId)
        assert.deepEqual([failedFull.working, failedFull.error, failedCompact.working, failedCompact.error],
          [false, 'model_tool_unavailable', false, 'model_tool_unavailable'], 'a released lease must not nullify its session error in either snapshot reader')
        assert.equal(failedFull.streamRunId, undefined)
        assert.deepEqual(chatFailure(failedFull), { kind: 'failed', reason: 'tools', raw: 'model_tool_unavailable', failureDetails: failedFull.failureDetails })
        assert.equal(failedFull.failureDetails?.code, 'model_tool_unavailable')
      })
    } finally { reader.release(); writer.release() }
  })
})

dbTest('a continuation keeps the tail snapshot state after an earlier version read', { timeout: 30_000 }, async t => {
  const [{ createRequestDatabaseScope, db, pool, withDatabaseClient }, schema, store, { userMessageEvent }, { chatFailure }, { eq, sql }] = snapshotRuntime!
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-tail-snapshot-${randomUUID()}`, botId = randomUUID(), holder = 'wrun_tail_snapshot'
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.bots).where(eq(schema.bots.ownerId, owner))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Tail snapshot fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Tail snapshot bot' })
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 1, message: { role: 'user', content: 'Earlier request' } },
      { id: randomUUID(), userId: owner, botId, position: 2, message: { role: 'assistant', content: 'Earlier reply' } },
    ])
    const previous = await store.chatView(owner, 200, botId)
    assert.equal(previous.working, false)
    const reader = await pool.connect(), writer = await pool.connect()
    try {
      const update = await writeBetweenChatReads(reader,
        () => withDatabaseClient(writer, async () => {
          const nextId = randomUUID()
          await db.transaction(async tx => {
            await tx.insert(schema.coordinatorEvents).values({ id: nextId, ...userMessageEvent(owner, 'Next request', { botId }), deliveredAt: new Date() })
            await tx.insert(schema.coordinatorSessions).values({ userId: owner, botId, leaseHolder: holder, leaseUntil: new Date(Date.now() + 600_000) }).onConflictDoNothing()
            await tx.insert(schema.coordinatorMessages).values({ id: randomUUID(), userId: owner, botId, position: 3, message: { role: 'user', content: 'Next request' } })
          })
        }),
        () => withDatabaseClient(reader, async () => {
          const poll = await store.chatVersion(owner, 200, botId)
          assert.equal(poll.working, false)
          return store.chatUpdate(owner, botId, previous.continuation)
        }))
      assert.ok('after' in update, 'the bounded continuation still uses a tail')
      assert.equal(update.items.at(-1)?.from, 'person')
      assert.equal(update.cursor, 3)
      assert.equal(update.working, true, 'an earlier idle version must not overwrite the newer claimed tail')
      assert.equal(update.streamRunId, holder)
      assert.equal(chatFailure(update), null)
    } finally { reader.release(); writer.release() }
  })
})

dbTest('a continuation cannot acknowledge a message inserted behind its replay boundary without delivering it', { timeout: 30_000 }, async t => {
  const [{ createRequestDatabaseScope, db, pool, withDatabaseClient }, schema, store, , , { eq, sql }] = snapshotRuntime!
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-gap-${randomUUID()}`, botId = randomUUID()
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.bots).where(eq(schema.bots.ownerId, owner))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Gap fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Gap bot' })
    const message = (position: number) => ({ id: randomUUID(), userId: owner, botId, position,
      message: { role: position === 2 ? 'assistant' : 'user', content: `Message ${position}` } })
    await db.insert(schema.coordinatorMessages).values([message(1), message(3)])
    const options = { versionLimit: 200 }
    const previous = await store.chatUpdate(owner, botId, undefined, options)
    assert.deepEqual(previous.items.map(item => item.position), [1, 3])
    assert.equal(previous.continuation?.after, 2)
    const reader = await pool.connect(), writer = await pool.connect()
    try {
      const update = await writeBetweenChatReads(reader,
        () => withDatabaseClient(writer, async () => { await db.insert(schema.coordinatorMessages).values(message(2)) }),
        () => withDatabaseClient(reader, () => store.chatUpdate(owner, botId, previous.continuation, options)))
      const current = await store.chatVersion(owner, 200, botId)
      assert.notEqual(current.version, previous.version)
      const merge = (cached: number[], page: Awaited<ReturnType<typeof store.chatUpdate>>) => [
        ...('after' in page ? cached.filter(position => position <= page.after) : []),
        ...page.items.map(item => item.position),
      ]
      const delivered = merge([1, 3], update)
      assert.deepEqual(delivered, update.version === current.version ? [1, 2, 3] : [1, 3], 'the version describes the transcript actually delivered')
      assert.ok(update.continuation)
      const next = await store.chatUpdate(owner, botId, update.continuation, options)
      assert.equal(next.version, current.version)
      assert.deepEqual(merge(delivered, next), [1, 2, 3], 'a late write cannot leak into a prefix proof before it is delivered')
      if (update.version !== current.version) assert.ok(!('after' in next), 'an invalid cached window must rebuild the first page')
    } finally { reader.release(); writer.release() }
  })
})

dbTest('the chat version changes exactly when the conversation or its inbox does, and costs a few bytes', async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, store, { recordCoordinatorEvent }, { userMessageEvent }, { and, eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('../coordinator-event-store'), import('../coordinator-events'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-version-${randomUUID()}`, botId = randomUUID(), otherBot = randomUUID()
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.userId, owner))
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.userId, owner))
      await db.delete(schema.bots).where(eq(schema.bots.ownerId, owner))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Version fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values([{ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Version bot' }, { id: otherBot, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Other bot' }])
    const empty = await store.chatVersion(owner, 200, botId)
    assert.deepEqual({ ...empty, version: undefined }, { version: undefined, expectedQuestionId: null, cursor: 0, working: false, error: null })

    await t.test('the compact read owns the live deadline and agrees with the full chat state', async () => {
      const leaseUntil = new Date(Date.now() + 300_000), wakeLeaseUntil = new Date(Date.now() + 120_000)
      const eventId = randomUUID()
      await db.insert(schema.coordinatorSessions).values({ userId: owner, botId, leaseHolder: 'fixture-live-lease', leaseUntil })
      await db.insert(schema.coordinatorEvents).values({ id: eventId, userId: owner, botId, kind: 'user_message', dedupeKey: `chat-live:${eventId}`, payload: { text: 'Live deadline fixture' }, wakeAttempts: 1, wakeLeaseUntil })
      try {
        const before = Date.now()
        const full = await store.chatView(owner, 200, botId)
        const version = await store.chatVersionState(owner, 200, botId)
        const expected = [leaseUntil.toISOString(), wakeLeaseUntil.toISOString()].sort()
        assert.deepEqual(version.expiries.map(date => date.toISOString()).sort(), expected)
        assert.ok(version.observedAt >= before && version.observedAt <= Date.now())
        assert.equal(full.working, true)
        assert.equal(version.working, full.working)
        assert.equal('expiries' in full, false, 'ordinary/history callers retain the existing ChatView shape')
        await db.update(schema.coordinatorSessions).set({ leaseUntil: new Date(0) }).where(and(eq(schema.coordinatorSessions.userId, owner), eq(schema.coordinatorSessions.botId, botId)))
        await db.update(schema.coordinatorEvents).set({ tier: 'background' }).where(eq(schema.coordinatorEvents.id, eventId))
        assert.deepEqual((await store.chatVersionState(owner, 200, botId)).expiries, [], 'expired leases and background inbox work do not schedule a read')
      } finally {
        await db.delete(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.id, eventId))
        await db.delete(schema.coordinatorSessions).where(and(eq(schema.coordinatorSessions.userId, owner), eq(schema.coordinatorSessions.botId, botId)))
      }
    })

    const reply = 'A long answer. '.repeat(200)
    await db.insert(schema.coordinatorMessages).values(Array.from({ length: 40 }, (_, index) => ({
      id: randomUUID(), userId: owner, botId, position: index + 1,
      message: index % 2 ? { role: 'assistant', mikkaStreamId: `s-${index}`, content: [{ type: 'text', text: reply }] } : { role: 'user', content: `question ${index}` },
    })))
    const first = await store.chatVersion(owner, 200, botId)
    assert.notEqual(first.version, empty.version)
    assert.equal(first.cursor, 40)
    assert.deepEqual(await store.chatVersion(owner, 200, botId), first, 'nothing changed: the same version')

    await db.insert(schema.coordinatorMessages).values({ id: randomUUID(), userId: owner, botId: otherBot, position: 1, message: { role: 'user', content: 'elsewhere' } })
    assert.equal((await store.chatVersion(owner, 200, botId)).version, first.version, 'another bot\'s chat is not this one')

    await db.update(schema.coordinatorMessages).set({ message: { role: 'assistant', mikkaStopped: true, content: [{ type: 'text', text: 'stopped' }] } })
      .where(and(eq(schema.coordinatorMessages.userId, owner), eq(schema.coordinatorMessages.botId, botId), eq(schema.coordinatorMessages.position, 40)))
    const edited = await store.chatVersion(owner, 200, botId)
    assert.notEqual(edited.version, first.version, 'a stored message rewritten in place changes the version')

    await recordCoordinatorEvent(db, userMessageEvent(owner, 'A new question', { botId }))
    const waiting = await store.chatVersion(owner, 200, botId)
    assert.notEqual(waiting.version, edited.version, 'a message waiting in the inbox changes the version')
    assert.equal(waiting.working, true)
    assert.equal(waiting.cursor, 40)

    const full = Buffer.byteLength(JSON.stringify(await store.chatView(owner, 200, botId)))
    const poll = Buffer.byteLength(JSON.stringify({ unchanged: true, ...waiting }))
    t.diagnostic(JSON.stringify({ event: 'chat_poll_bytes', full, unchanged: poll }))
    assert.ok(poll * 50 < full, `unchanged poll ${poll} bytes, full read ${full}`)

    const cold = await measured(() => store.chatView(owner, 200, botId))
    const previous = cold.value
    const legacyReload = await measured(() => store.chatView(owner, 200, botId))
    const warm = await measured(async () => ({ unchanged: true, ...await store.chatVersion(owner, 200, botId) }))
    const restored = await measured(() => store.chatUpdate(owner, botId, previous.continuation))
    assert.ok('after' in restored.value)
    const restoredTail = restored.value
    assert.deepEqual(restoredTail.items, previous.items.filter(item => item.pending || item.position > restoredTail.after))
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 41, message: { role: 'user', content: 'Next question' } },
      { id: randomUUID(), userId: owner, botId, position: 42, message: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'delta-tool', toolName: 'read_file', input: { path: 'fixture' } }] } },
      { id: randomUUID(), userId: owner, botId, position: 43, message: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'delta-tool', toolName: 'read_file', output: { type: 'text', value: 'read' } }] } },
      { id: randomUUID(), userId: owner, botId, position: 44, message: { role: 'assistant', content: 'The new answer' } },
    ])
    const deltaRead = await measured(() => store.chatUpdate(owner, botId, previous.continuation))
    const delta = deltaRead.value
    assert.ok('after' in delta, 'an append reads only the overlapping tail')
    const complete = await store.chatView(owner, 200, botId)
    assert.equal(delta.baseCursor, previous.cursor)
    const prefix = previous.items.filter(item => !item.pending && item.position <= delta.after)
    assert.deepEqual([...prefix, ...delta.items], complete.items, 'pending input and tool-result grouping match a full read')
    const deltaBytes = Buffer.byteLength(JSON.stringify(delta))
    t.diagnostic(JSON.stringify({ event: 'chat_delta_bytes', full: Buffer.byteLength(JSON.stringify(complete)), delta: deltaBytes }))
    assert.ok(deltaBytes * 10 < Buffer.byteLength(JSON.stringify(complete)))

    await db.update(schema.coordinatorMessages).set({ message: { role: 'assistant', content: 'Earlier reply was corrected' } }).where(and(eq(schema.coordinatorMessages.userId, owner), eq(schema.coordinatorMessages.botId, botId), eq(schema.coordinatorMessages.position, 2)))
    assert.ok(!('after' in await store.chatUpdate(owner, botId, complete.continuation)), 'rewriting an older message invalidates the prefix proof')
    assert.ok(!('after' in await store.chatUpdate(owner, otherBot, complete.continuation)), 'another bot cannot reuse this prefix')

    const beforeDelete = await store.chatView(owner, 200, botId)
    await db.delete(schema.coordinatorMessages).where(and(eq(schema.coordinatorMessages.userId, owner), eq(schema.coordinatorMessages.botId, botId), eq(schema.coordinatorMessages.position, 1)))
    const deletion = await measured(() => store.chatUpdate(owner, botId, beforeDelete.continuation))
    assert.ok(!('after' in deletion.value), 'deleting a cached prefix row invalidates its proof')
    assert.ok(!deletion.value.items.some(item => item.position === 1))
    t.diagnostic(JSON.stringify({ event: 'read_cache_measurement', surface: 'bot-chat-store', scope: 'data-read-path_not_page_http', fixtureMessages: 40,
      legacyReload: readMetrics(legacyReload), cold: readMetrics(cold), warmKnown: readMetrics(warm), reloadRestored: readMetrics(restored), appendedTurnDelta: readMetrics(deltaRead), deletion: readMetrics(deletion) }))

    await db.insert(schema.coordinatorMessages).values(Array.from({ length: 210 }, (_, index) => ({ id: randomUUID(), userId: owner, botId, position: 45 + index, message: { role: 'user', content: `Long absence ${index}` } })))
    const resumed = await store.chatUpdate(owner, botId, complete.continuation)
    assert.ok(!('after' in resumed), 'more than a window of new messages must resnapshot rather than skip a gap')
    assert.ok(resumed.historyBefore)
    const through = resumed.items[1].position - 1
    const older = await store.chatView(owner, 200, botId, { through })
    assert.ok(older.items[0].position < resumed.items[0].position, 'older messages are fetched only on request')
    const paged = [...older.items, ...resumed.items.filter(item => item.pending || item.position > through)]
    assert.equal(new Set(paged.map(item => item.position)).size, paged.length, 'overlapping pages contain no duplicate rows')
    assert.ok(!older.items.some(item => item.pending), 'historical pages never repeat the current inbox')
  })
})

dbTest('a chat tail never reads back the private tool data or bodies of its proven prefix', async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, store, { and, eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-metadata-${randomUUID()}`, botId = randomUUID(), otherBot = randomUUID()
  const mine = and(eq(schema.coordinatorMessages.userId, owner), eq(schema.coordinatorMessages.botId, botId))
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.userId, owner))
      await db.delete(schema.bots).where(eq(schema.bots.ownerId, owner))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })
  await scope.run(async () => {
    // Disposable setup is outside measured reads. No model work is started.
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Metadata fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    await db.insert(schema.bots).values([{ id: botId, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Metadata bot' }, { id: otherBot, ownerId: owner, workspaceId: await seedFixtureWorkspace(pool, owner), name: 'Other bot' }])
    const body = 'BODY_MUST_NOT_REPLAY_FROM_PREFIX '.repeat(150)
    const messages: Record<string, unknown>[] = Array.from({ length: 40 }, (_, index) => index % 2
      ? { role: 'assistant', content: body + index } : { role: 'user', content: `Question ${index}` })
    const call = (id: string, target: string) => ({ type: 'tool-call', toolCallId: id, toolName: 'github_call', input: { name: 'get_issue', arguments: { path: target, privatePayload: 'INPUT_MUST_STAY_IN_DB'.repeat(100) } } })
    const receipt = (id: string, failed = false) => ({ type: 'tool-result', toolCallId: id, toolName: 'github_call', output: { type: 'json', value: { ...(failed ? { error: { code: 'access_denied', detail: 'workspace_mismatch' } } : { ok: true }), rows: 'OUTPUT_MUST_STAY_IN_DB'.repeat(100) } } })
    messages[1] = { role: 'assistant', content: [{ type: 'text', text: body }, call('same-call', 'first/private/path'), { type: 'tool-call', toolCallId: 'hidden-call', toolName: 'list_agents', input: {} }] }
    messages[2] = { role: 'tool', content: [receipt('same-call', true)] }
    messages[3] = { role: 'assistant', content: [call('next-call', 'second/private/path')] }
    messages[4] = { role: 'tool', content: [receipt('next-call')] }
    messages[7] = { role: 'assistant', content: [call('same-call', 'another/reply/path')] }
    messages[8] = { role: 'tool', content: [receipt('same-call')] }
    await db.insert(schema.coordinatorMessages).values(messages.map((message, index) => ({ id: randomUUID(), userId: owner, botId, position: index + 1, message })))

    const cold = await measured(() => store.chatView(owner, 200, botId))
    const legacyReload = await measured(() => store.chatView(owner, 200, botId))
    const previous = cold.value
    assert.ok(previous.continuation)
    const proof = previous.continuation
    const warmKnown = await measured(async () => ({ unchanged: true, ...await store.chatVersion(owner, 200, botId) }))
    const normalTail = await measured(() => store.chatUpdate(owner, botId, proof))
    assert.ok('after' in normalTail.value)
    assert.equal(normalTail.value.after, proof.after)
    const serialized = JSON.stringify(normalTail.value)
    for (const forbidden of ['first/private/path', 'another/reply/path', 'access_denied', 'INPUT_MUST_STAY_IN_DB',
      'OUTPUT_MUST_STAY_IN_DB', 'inputPreview', 'outputPreview', 'quotePreview', 'hidden-call', 'toolMetadata']) {
      assert.equal(serialized.includes(forbidden), false, forbidden)
    }
    assert.ok(normalTail.resultBytes * 5 < cold.resultBytes, 'database egress includes only the tail')
    assert.ok(normalTail.responseBytes * 5 < cold.responseBytes, 'the response does not retransmit the prefix')
    assert.ok(!('after' in await store.chatUpdate(owner, otherBot, proof)), 'proofs cannot authorize another bot')

    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 41, message: { role: 'user', content: 'Next question' } },
      { id: randomUUID(), userId: owner, botId, position: 42, message: { role: 'assistant', content: [call('new-call', 'new/path')] } },
      { id: randomUUID(), userId: owner, botId, position: 43, message: { role: 'tool', content: [receipt('new-call')] } },
      { id: randomUUID(), userId: owner, botId, position: 44, message: { role: 'assistant', content: 'New answer' } },
    ])
    const appended = await measured(() => store.chatUpdate(owner, botId, normalTail.value.continuation))
    assert.ok('after' in appended.value)
    const delta = appended.value
    const complete = await store.chatView(owner, 200, botId)
    const prefix = previous.items.filter(item => !item.pending && item.position <= delta.after)
    assert.deepEqual([...prefix, ...delta.items], complete.items, 'repeated tool IDs across replies preserve their own targets')

    await db.update(schema.coordinatorMessages).set({ message: { role: 'assistant', content: [call('same-call', 'edited/path')] } }).where(and(mine, eq(schema.coordinatorMessages.position, 2)))
    const edited = await measured(() => store.chatUpdate(owner, botId, proof))
    assert.ok(!('after' in edited.value))
    assert.ok(edited.value.continuation)
    await db.delete(schema.coordinatorMessages).where(and(mine, eq(schema.coordinatorMessages.position, 8)))
    const deleted = await measured(() => store.chatUpdate(owner, botId, edited.value.continuation))
    assert.ok(!('after' in deleted.value))
    assert.ok(!deleted.value.items.some(item => item.position === 8))
    t.diagnostic(JSON.stringify({ event: 'read_cache_measurement', surface: 'bot-chat-tool-metadata', scope: 'data-read-path_not_page_http', fixtureMessages: messages.length,
      legacyReload: readMetrics(legacyReload), cold: readMetrics(cold), warmKnown: readMetrics(warmKnown), normalTail: readMetrics(normalTail), appendedTurnDelta: readMetrics(appended), prefixEdit: readMetrics(edited), deletion: readMetrics(deleted) }))
    assert.ok(deleted.value.continuation)
    const lastProof = deleted.value.continuation
    assert.ok(!('after' in await store.chatUpdate(owner, botId, { ...lastProof, cursor: 999 })), 'a cursor ahead of the stored chat still resets')
    await db.insert(schema.coordinatorMessages).values(Array.from({ length: 210 }, (_, index) => ({ id: randomUUID(), userId: owner, botId, position: 45 + index, message: { role: 'user', content: `Reconnect ${index}` } })))
    const resumed = await store.chatUpdate(owner, botId, lastProof)
    assert.ok(!('after' in resumed), 'a valid prefix cannot skip more than a window of appended messages')
  })
})

dbTest('chatView, chatUpdate tail, and chatVersionState agree on factoryFlow across the full Bot Home Chat lifecycle', { timeout: 30_000 }, async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, store, { userMessageEvent }, { and, eq, sql }, { captureRunFailure }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('../coordinator-events'), import('drizzle-orm'), import('@mikka/protocol/run-failure'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-chat-factory-flow-${randomUUID()}`, botId = randomUUID()
  const mine = and(eq(schema.coordinatorMessages.userId, owner), eq(schema.coordinatorMessages.botId, botId))
  const mySession = and(eq(schema.coordinatorSessions.userId, owner), eq(schema.coordinatorSessions.botId, botId))
  const myEvents = and(eq(schema.coordinatorEvents.userId, owner), eq(schema.coordinatorEvents.botId, botId))
  t.after(async () => {
    await scope.run(async () => {
      await db.delete(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.userId, owner))
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.userId, owner))
      await db.delete(schema.coordinatorSessions).where(eq(schema.coordinatorSessions.userId, owner))
      await db.delete(schema.bots).where(eq(schema.bots.ownerId, owner))
      await db.execute(sql`delete from "user" where id = ${owner}`)
    })
    await scope.close()
  })

  async function assertAllAgree(
    expected: unknown,
    label: string,
    options: { enabled?: boolean; continuation?: Awaited<ReturnType<typeof store.chatView>>['continuation'] } = {},
  ) {
    const enabledOpt = options.enabled === undefined ? {} : { enabled: options.enabled }
    const full = await store.chatView(owner, 200, botId, { ...enabledOpt, versionLimit: 200 })
    const compact = await store.chatVersionState(owner, 200, botId, enabledOpt)
    const compactRepeat = await store.chatVersion(owner, 200, botId, enabledOpt)
    assert.equal(full.version, compact.version, `${label}: full read and conditional version match`)
    assert.deepEqual(full.factoryFlow, expected, `${label}: chatView`)
    assert.deepEqual(compact.factoryFlow, expected, `${label}: chatVersionState`)
    assert.deepEqual(compactRepeat.factoryFlow, expected, `${label}: deterministic repeat chatVersion`)
    if (expected === undefined) {
      assert.equal('factoryFlow' in full, false, `${label}: chatView omits undefined key`)
      assert.equal('factoryFlow' in compact, false, `${label}: chatVersionState omits undefined key`)
    }
    if (options.continuation) {
      const tail = await store.chatUpdate(owner, botId, options.continuation, { ...enabledOpt, versionLimit: 200 })
      assert.equal(tail.version, compact.version, `${label}: bounded tail uses the complete chat version`)
      assert.ok('after' in tail, `${label}: expected bounded tail read`)
      assert.deepEqual(tail.factoryFlow, expected, `${label}: chatUpdate tail`)
    }
    return full
  }

  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${owner}, 'Factory flow fixture', ${`${owner}@example.invalid`}, false, now(), now())`)
    const workspaceId = await seedFixtureWorkspace(pool, owner)
    const { seedBoundBot } = await import('../../tests/support/workspace-admin-db')
    const { ensureBotHomeThread } = await import('../threads/store')
    const { admitForemanTurn, settleForemanTurn } = await import('../factory/foreman')
    await seedBoundBot(pool, workspaceId, owner, { id: botId, name: 'Factory flow bot' })

    // 1. Empty chat omits factoryFlow.
    await assertAllAgree(undefined, 'empty chat')

    // 2. Pending user message: working when enabled, omitted when disabled — and version rotates on enabled flip.
    const eventId = randomUUID()
    const eventAt = new Date('2026-12-28T11:00:00.000Z')
    await db.insert(schema.coordinatorEvents).values({ id: eventId, ...userMessageEvent(owner, 'Summarize PR #58', { botId }), createdAt: eventAt })
    await assertAllAgree({ stage: 'triage', stages: ['triage'], workStatus: 'working' }, 'pending input enabled')
    const pendingEnabledVersion = (await store.chatVersion(owner, 200, botId, { enabled: true })).version
    assert.equal((await store.chatVersion(owner, 200, botId, { enabled: true })).version, pendingEnabledVersion, 'steady-state version stays unchanged')
    await assertAllAgree(undefined, 'pending input disabled', { enabled: false })
    const pendingDisabledVersion = (await store.chatVersion(owner, 200, botId, { enabled: false })).version
    assert.notEqual(pendingDisabledVersion, pendingEnabledVersion, 'enabled toggle rotates version when factoryFlow changes without a new message')

    // 3. Failed wake without session error uses persisted event timestamp.
    await db.update(schema.coordinatorEvents).set({ wakeAttempts: 8, wakeLastError: 'wake_exhausted', wakeLeaseUntil: null }).where(myEvents)
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'failed', since: eventAt.toISOString() },
      workStatus: 'blocked',
    }, 'wake exhausted')

    // 4. Claimed active lease supersedes wake failure -> working; lease expiry rotates version without a new message.
    await db.update(schema.coordinatorEvents).set({ deliveredAt: new Date('2026-12-28T11:01:00.000Z') }).where(myEvents)
    const msg1At = new Date('2026-12-28T11:01:00.000Z')
    await db.insert(schema.coordinatorMessages).values({ id: randomUUID(), userId: owner, botId, position: 1, createdAt: msg1At, message: { role: 'user', content: 'Summarize PR #58' } })
    await db.insert(schema.coordinatorSessions).values({ userId: owner, botId, leaseHolder: 'wrun_flow_1', leaseUntil: new Date(Date.now() + 600_000) })
    await assertAllAgree({ stage: 'triage', stages: ['triage'], workStatus: 'working' }, 'active lease')
    const activeLeaseVersion = (await store.chatVersion(owner, 200, botId)).version

    // 5. Silent lease expiry on trailing user message -> honest failed when enabled, omitted when disabled.
    await db.update(schema.coordinatorSessions).set({ leaseHolder: null, leaseUntil: null }).where(mySession)
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'failed', since: msg1At.toISOString() },
      workStatus: 'blocked',
    }, 'unanswered trailing user message enabled')
    const expiredLeaseVersion = (await store.chatVersion(owner, 200, botId)).version
    assert.notEqual(expiredLeaseVersion, activeLeaseVersion, 'lease expiry rotates version when factoryFlow transitions working -> failed')
    assert.equal((await store.chatVersion(owner, 200, botId)).version, expiredLeaseVersion, 'steady-state failed poll stays unchanged')
    await assertAllAgree(undefined, 'unanswered trailing user message disabled', { enabled: false })

    // Reasoning and tool activity can outlive the lease. Neither is an answer.
    for (const part of [{ type: 'reasoning', text: 'thinking' },
      { type: 'tool-call', toolCallId: 'only', toolName: 'read_file', input: {} }]) {
      const id = randomUUID()
      await db.insert(schema.coordinatorMessages).values({ id, userId: owner, botId, position: 2,
        createdAt: new Date('2026-12-28T11:01:30.000Z'), message: { role: 'assistant', content: [part] } })
      await assertAllAgree({
        stage: 'triage', stages: ['triage'], needsYou: { kind: 'failed', since: msg1At.toISOString() }, workStatus: 'blocked',
      }, 'interrupted turn with ' + part.type + ' only')
      await db.delete(schema.coordinatorMessages).where(eq(schema.coordinatorMessages.id, id))
    }

    // 6. Clean answered reply with trailing tool result AND trailing event row (tail read omits assistant row from tail.items!).
    const replyAt = new Date('2026-12-28T11:02:00.000Z')
    const eventRowAt = new Date('2026-12-28T11:03:00.000Z')
    await db.insert(schema.coordinatorMessages).values([
      {
        id: randomUUID(), userId: owner, botId, position: 2, createdAt: replyAt,
        message: { role: 'assistant', mikkaStreamId: 'wrun_flow_1:0', content: [{ type: 'text', text: 'PR #58 adds Warp Factory projection.' }, { type: 'tool-call', toolCallId: 'c-1', toolName: 'read_file', input: {} }] },
      },
      {
        id: randomUUID(), userId: owner, botId, position: 3, createdAt: new Date('2026-12-28T11:02:01.000Z'),
        message: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c-1', toolName: 'read_file', output: { type: 'text', value: 'ok' } }] },
      },
    ])
    await assertAllAgree(undefined, 'an unlinked assistant reply is not a Factory answer')
    const admitted = await db.transaction(async tx => {
      const home = await ensureBotHomeThread(tx, { ownerId: owner, workspaceId, botId })
      assert.ok(home)
      const target = { ownerId: owner, workspaceId, botId, threadId: home.id }
      const receipt = await admitForemanTurn(tx, target, eventId)
      await settleForemanTurn(tx, target, eventId, 'answer')
      return { ...receipt, target }
    })
    const answered = await assertAllAgree({
      stage: 'completed',
      stages: ['triage', 'handoff', 'completed'],
      completion: 'answered',
      workStatus: 'done',
    }, 'answered reply with trailing tool row')
    const eventRow = (position: number) => ({
      id: randomUUID(), userId: owner, botId, position, createdAt: eventRowAt,
      message: { role: 'user', content: '[Event] Run finished', mikkaDisplay: { version: 1, kind: 'event', line: { kind: 'runFinished', runId: null, issueId: null, status: 'succeeded', title: 'CI' } } },
    })
    await db.insert(schema.coordinatorMessages).values(eventRow(4))
    const withTrailingEvent = await assertAllAgree({
      stage: 'completed',
      stages: ['triage', 'handoff', 'completed'],
      completion: 'answered',
      workStatus: 'done',
    }, 'answered reply followed by event row', { continuation: answered.continuation })
    // Even a tail read whose continuation starts at the event row (excluding pos 2 assistant) still preserves answered!
    await assertAllAgree({
      stage: 'completed',
      stages: ['triage', 'handoff', 'completed'],
      completion: 'answered',
      workStatus: 'done',
    }, 'tail read containing only trailing event row', { continuation: withTrailingEvent.continuation })

    // The live turn can predate the entire message window. Only the flow
    // changes when a previously hidden unanswered message is recorded.
    await db.insert(schema.coordinatorMessages).values(Array.from({ length: 201 }, (_, index) => eventRow(6 + index)))
    const eventsOnly = await assertAllAgree(answered.factoryFlow, 'answer before 201 events')
    assert.equal(eventsOnly.items.length, 200, 'the transcript stays bounded')
    assert.ok(eventsOnly.items.every(item => item.from === 'event'))
    const firstPage = await store.chatUpdate(owner, botId, undefined, { versionLimit: 200 })
    assert.equal(firstPage.version, eventsOnly.version)
    assert.deepEqual(firstPage.factoryFlow, answered.factoryFlow)
    await db.insert(schema.coordinatorMessages).values({
      id: randomUUID(), userId: owner, botId, position: 5, createdAt: eventRowAt,
      message: { role: 'user', content: 'Unanswered follow-up' },
    })
    await assertAllAgree(answered.factoryFlow, 'out-of-window transcript changes do not override an admitted answer')
    const followUp = randomUUID()
    await db.transaction(async tx => {
      await admitForemanTurn(tx, admitted.target, followUp)
      await settleForemanTurn(tx, admitted.target, followUp, 'failed')
    })
    const [terminal] = await db.select().from(schema.factoryAttempts).where(eq(schema.factoryAttempts.id, followUp))
    const failed = await assertAllAgree({
      stage: 'triage', stages: ['triage'], needsYou: { kind: 'failed', since: terminal.finishedAt!.toISOString() }, workStatus: 'blocked',
    }, 'unanswered follow-up before 201 events', { continuation: eventsOnly.continuation })
    assert.notEqual(failed.version, eventsOnly.version, 'a changed turn outside the window still rotates the version')
    await db.delete(schema.coordinatorMessages).where(and(mine, sql`${schema.coordinatorMessages.position} > 4`))

    // Historical pagination (through) omits live factoryFlow.
    const older = await store.chatView(owner, 200, botId, { through: 2 })
    assert.equal('factoryFlow' in older, false, 'historical pages omit live factoryFlow')

    // 7. Stopped/cancelled turn (including trailing tool row).
    const stoppedAt = new Date('2026-12-28T11:04:00.000Z')
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 5, createdAt: new Date('2026-12-28T11:03:30.000Z'), message: { role: 'user', content: 'Cancel this one' } },
      { id: randomUUID(), userId: owner, botId, position: 6, createdAt: stoppedAt, message: { role: 'assistant', mikkaStopped: true, mikkaStreamId: 'eve:s1:t2', content: [{ type: 'text', text: 'Partial' }, { type: 'tool-call', toolCallId: 'c-2', toolName: 'read_file', input: {} }] } },
      { id: randomUUID(), userId: owner, botId, position: 7, createdAt: new Date('2026-12-28T11:04:01.000Z'), message: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c-2', toolName: 'read_file', output: { type: 'json', value: { error: 'cancelled' } } }] } },
    ])
    await db.transaction(async tx => {
      const stop = randomUUID()
      await admitForemanTurn(tx, admitted.target, stop)
      await settleForemanTurn(tx, admitted.target, stop, 'cancelled')
    })
    const cancelled = await assertAllAgree({
      stage: 'cancelled',
      stages: ['triage', 'cancelled'],
      workStatus: 'done',
    }, 'stopped turn with trailing tool row', { continuation: withTrailingEvent.continuation })

    // 8. Blocked failure via hosted refusal (with lastFailure = null rotating version!) and via structured quota failureDetails.
    const cancelledVersion = (await store.chatVersion(owner, 200, botId)).version
    // Pre-admission wake failures have no personal turn receipt.
    await db.delete(schema.factoryTasks).where(eq(schema.factoryTasks.id, admitted.taskId))
    const errAt = new Date('2026-12-28T11:05:00.000Z')
    const quotaFailure = captureRunFailure({ statusCode: 429, error: { code: 'insufficient_quota', message: 'Quota used.' } }, { runId: 'wrun_quota' })
    await db.update(schema.coordinatorSessions).set({ lastError: 'points_exhausted', lastErrorAt: errAt, lastFailure: null }).where(mySession)
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: errAt.toISOString() },
      workStatus: 'blocked',
    }, 'hosted points_exhausted blocked', { continuation: cancelled.continuation })
    assert.notEqual((await store.chatVersion(owner, 200, botId)).version, cancelledVersion, 'Eve lastError with null lastFailure rotates version')

    await db.update(schema.coordinatorSessions).set({ lastError: 'turn_failed', lastErrorAt: errAt, lastFailure: quotaFailure }).where(mySession)
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: errAt.toISOString() },
      workStatus: 'blocked',
    }, 'structured quota failureDetails blocked in both full and compact', { continuation: cancelled.continuation })

    // 8b. Disabled bot with active lease OR pending input + session.lastFailure agrees on blocked in both full and compact reads.
    await db.update(schema.coordinatorSessions).set({ leaseHolder: 'wrun_disabled_lease', leaseUntil: new Date(Date.now() + 600_000) }).where(mySession)
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: errAt.toISOString() },
      workStatus: 'blocked',
    }, 'disabled bot with active lease + quota lastFailure', { enabled: false })
    await db.update(schema.coordinatorSessions).set({ leaseHolder: null, leaseUntil: null }).where(mySession)
    const pendingErrEventId = randomUUID()
    await db.insert(schema.coordinatorEvents).values({ id: pendingErrEventId, ...userMessageEvent(owner, 'Retry while disabled', { botId }), createdAt: new Date('2026-12-28T11:05:30.000Z') })
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: errAt.toISOString() },
      workStatus: 'blocked',
    }, 'disabled bot with pending input + quota lastFailure', { enabled: false })
    await db.delete(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.id, pendingErrEventId))

    await db.update(schema.coordinatorSessions).set({ lastError: 'model_tool_unavailable', lastErrorAt: errAt, lastFailure: null }).where(mySession)
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'failed', since: errAt.toISOString() },
      workStatus: 'blocked',
    }, 'non-blocked turn error failed', { continuation: cancelled.continuation })

    // 9. Quiet native outcome & whitespace/newline-only quiet assistant rows -> never fabricate answered.
    await db.update(schema.coordinatorSessions).set({ lastError: null, lastErrorAt: null, lastFailure: null }).where(mySession)
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 8, createdAt: new Date('2026-12-28T11:06:00.000Z'), message: { role: 'user', content: 'Quiet ping', mikkaEveAccepted: true } },
      { id: randomUUID(), userId: owner, botId, position: 9, createdAt: new Date('2026-12-28T11:06:05.000Z'), message: { role: 'assistant', content: [], mikkaStreamId: 'eve:s1:t3' } },
    ])
    await assertAllAgree(undefined, 'quiet native outcome (empty array)')
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 10, createdAt: new Date('2026-12-28T11:06:10.000Z'), message: { role: 'assistant', content: '\n', mikkaStreamId: 'eve:s1:t4' } },
      { id: randomUUID(), userId: owner, botId, position: 11, createdAt: new Date('2026-12-28T11:06:15.000Z'), message: { role: 'assistant', content: '\n[quiet]\n', mikkaStreamId: 'eve:s1:t5' } },
      { id: randomUUID(), userId: owner, botId, position: 12, createdAt: new Date('2026-12-28T11:06:20.000Z'), message: { role: 'assistant', content: [{ type: 'text', text: '\r\n[quiet]\t' }], mikkaStreamId: 'eve:s1:t6' } },
    ])
    await assertAllAgree(undefined, 'newline-only and newline-padded quiet assistant rows')
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 13, createdAt: new Date('2026-12-28T11:06:25.000Z'), message: { role: 'assistant', content: '\u3000\u00a0', mikkaStreamId: 'eve:s1:t7' } },
      { id: randomUUID(), userId: owner, botId, position: 14, createdAt: new Date('2026-12-28T11:06:30.000Z'), message: { role: 'assistant', content: [{ type: 'text', text: '\ufeff[quiet]\u2029' }], mikkaStreamId: 'eve:s1:t8' } },
    ])
    await assertAllAgree(undefined, 'Unicode whitespace and Unicode-padded quiet assistant rows')

    // 10. Welcome failure -> blocked/failed, never answered.
    await db.delete(schema.coordinatorMessages).where(mine)
    const welcomeErrAt = new Date('2026-12-28T11:07:00.000Z')
    await db.insert(schema.coordinatorMessages).values({
      id: randomUUID(), userId: owner, botId, position: 1, createdAt: welcomeErrAt,
      message: { role: 'user', content: '[Welcome] First greeting', mikkaFailure: 'executionModelUnknown' },
    })
    await assertAllAgree({
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: welcomeErrAt.toISOString() },
      workStatus: 'blocked',
    }, 'welcome failure')
  })
})
