import { DECISION_MODEL } from './decision'
import { priorHistory } from '../eve/history'
import type { DecisionExecution } from './decide'
import assert from 'node:assert/strict'
import { decisionTimeoutMs } from './decision-timeout'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { isE2eTarget } from '../../tests/helpers/e2e-target.mjs'
import { ownLiveRuntime } from '../../tests/support/live-runtime'
import { seedCoordinator } from '../../tests/support/coordinator-bot'
import { captureRunFailure } from '@mikka/protocol/run-failure'
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'

const fixtureWorkspace = async (ownerId: string) => seedFixtureWorkspace((await import('../db')).pool, ownerId)

// Every bot chats on the Coordinator harness; botId keeps their chats apart.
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

dbTest('trusted host notices and legacy receipts keep masked display projection across chatView and botChatSnapshot', async t => {
  const [{ createRequestDatabaseScope, db }, schema, store, { recordPersonalSubmission }, { eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('../coordinator-submission'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!), owner = `display-boundary-${randomUUID()}`, botId = randomUUID()
  t.after(() => scope.close())
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values (${owner},'Display fixture',${`${owner}@example.invalid`},true,now(),now())`)
    await db.insert(schema.bots).values({ id: botId, ownerId: owner, workspaceId: await fixtureWorkspace(owner), name: 'Display fixture' })
    const noticeId = randomUUID()
    const notice = {
      role: 'user', content: '[Event] quota switched',
      mikkaDisplay: { version: 1, kind: 'event', line: { kind: 'other', title: null, status: null, issueId: null, runId: null } },
      mikkaEvent: { packet: '{}', eventKind: 'quota_switch', observedState: null, notice: { kind: 'quotaSwitch', subscription: 'codex', plan: null, keyProvider: 'example', keyName: null } },
    }
    await db.insert(schema.coordinatorMessages).values({ id: noticeId, userId: owner, botId, position: 1, message: notice })
    const view = await store.chatView(owner, 200, botId)
    assert.deepEqual([view.items[0].from, view.items[0].text, view.items[0].notice?.kind], ['event', '', 'quotaSwitch'])
    assert.equal((await store.botChatSnapshot(owner)).items[botId].line, null)
    assert.deepEqual(await priorHistory({ ownerId: owner, botId, workspaceId: await fixtureWorkspace(owner), surface: 'web' }),
      [{ id: noticeId, role: 'user', text: notice.content }], 'the importer leaves presentation metadata in storage')

    const token = 'ghu_' + 'T'.repeat(36), text = `[Welcome] Please explain this literal protocol example ${token}`
    const masked = text.replace(token, '[secret:github-token]')
    const receipt = await recordPersonalSubmission(db, owner, text, { botId, submissionId: randomUUID() })
    await db.update(schema.coordinatorEvents).set({ deliveredAt: new Date(), payload: sql`payload - 'source'` }).where(eq(schema.coordinatorEvents.id, receipt.eventId))
    await db.insert(schema.coordinatorMessages).values({
      id: randomUUID(), userId: owner, botId, position: 2,
      message: { role: 'user', content: 'This chat is linked to issue internal-only.\n\n' + masked, mikkaUserEvent: { id: receipt.eventId, sentAt: new Date().toISOString() } },
    })
    const history = await store.chatView(owner, 200, botId)
    assert.equal(history.items.find(item => item.from === 'person')?.text, masked, 'legacy authenticated input uses its bound receipt and existing credential mask')
    assert.equal(((await store.botChatSnapshot(owner)).items)[botId].line, masked, 'legacy list preview shares the same masked receipt projection')
    assert.ok(!JSON.stringify(history).includes(token), 'legacy recovery cannot reintroduce an unmasked event credential')
  })
})

dbTest('failed wake state stays with its owner and bot, and active leases/replies update chatView cleanly', async t => {
  const [{ createRequestDatabaseScope, db }, schema, store, { recordCoordinatorEvent }, { userMessageEvent }, { and, eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('../coordinator-event-store'), import('../coordinator-events'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-wake-state-${randomUUID()}`, peer = `test-wake-peer-${randomUUID()}`
  const botId = randomUUID(), peerBotId = randomUUID()
  t.after(async () => {
    t.diagnostic(JSON.stringify({ event: 'coordinator_db_fixture_retained', fixtureOwnerIds: [owner, peer], database: 'mikka_e2e' }))
    await scope.close()
  })
  await scope.run(async () => {
    for (const id of [owner, peer]) await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${id}, 'Wake fixture', ${`${id}@example.invalid`}, false, now(), now())`)
    const coordinator = (await seedCoordinator(owner)).botId
    await db.insert(schema.bots).values([
      { id: botId, ownerId: owner, workspaceId: await fixtureWorkspace(owner), name: 'Owner bot' },
      { id: peerBotId, ownerId: peer, workspaceId: await fixtureWorkspace(peer), name: 'Peer bot' },
    ])
    await recordCoordinatorEvent(db, userMessageEvent(owner, 'Original pending request', { botId }))
    await recordCoordinatorEvent(db, userMessageEvent(owner, 'Separate Coordinator request', { botId: coordinator }))
    await recordCoordinatorEvent(db, userMessageEvent(peer, 'Peer private request', { botId: peerBotId }))
    const botEvents = and(eq(schema.coordinatorEvents.userId, owner), eq(schema.coordinatorEvents.botId, botId))
    assert.equal(((await store.botChatSnapshot(owner)).items)[botId].working, true, 'a new pending bot has a spinner even before its session exists')
    await db.update(schema.coordinatorEvents).set({ wakeAttempts: 1, wakeLeaseUntil: new Date(Date.now() - 1) }).where(botEvents)
    const unconfirmed = await store.chatView(owner, 200, botId)
    assert.equal(unconfirmed.cursor, 0, 'pending input is outside the stored cursor')
    assert.equal(unconfirmed.streamRunId, undefined, 'pending wake never grants a stream run')
    assert.deepEqual([unconfirmed.working, unconfirmed.error], [false, 'wake_start_unconfirmed'])
    assert.deepEqual(unconfirmed.items.map(item => [item.text, item.pending]), [['Original pending request', true]])
    assert.equal(((await store.botChatSnapshot(owner)).items)[botId].working, false)
    assert.equal((await store.chatView(owner, 200, coordinator)).working, true, 'another chat keeps its own pending state')
    assert.deepEqual(Object.keys((await store.botChatSnapshot(owner)).items).sort(), [botId, coordinator].sort(), 'peer bot metadata stays private')
    assert.equal((await store.chatView(peer, 200, peerBotId)).working, true)
    await db.update(schema.coordinatorEvents).set({ wakeLastError: 'wake_failed', wakeLeaseUntil: null }).where(botEvents)
    assert.equal((await store.chatView(owner, 200, botId)).error, 'wake_failed')
    await db.update(schema.coordinatorEvents).set({ wakeAttempts: 8, wakeLastError: 'wake_exhausted' }).where(botEvents)
    assert.equal((await store.chatView(owner, 200, botId)).error, 'wake_exhausted')

    // Deliver the message and lease the chat.
    await db.update(schema.coordinatorEvents).set({ deliveredAt: new Date() }).where(botEvents)
    await db.insert(schema.coordinatorMessages).values({ id: randomUUID(), userId: owner, botId, position: 1, message: { role: 'user', content: 'Original pending request' } })
    await db.insert(schema.coordinatorSessions).values({ userId: owner, botId, leaseHolder: 'wrun_recovered-turn', leaseUntil: new Date(Date.now() + 600_000) })
    assert.equal((await store.chatView(owner, 200, botId)).streamRunId, 'wrun_recovered-turn')
    assert.equal((await store.chatView(owner, 200, coordinator)).streamRunId, undefined, 'a bot run stays in its own chat')
    assert.equal((await store.chatView(peer, 200, peerBotId)).streamRunId, undefined, 'a peer cannot receive the run')
    assert.equal((await store.chatView(owner, 200, botId)).working, true, 'a real turn supersedes old wake errors')

    const streamId = 'wrun_recovered-turn:0', replyId = randomUUID()
    await db.insert(schema.coordinatorMessages).values({ id: replyId, userId: owner, botId, position: 2, message: { role: 'assistant', content: 'Recovered reply', mikkaStreamId: streamId } })
    const finishing = await store.chatView(owner, 200, botId)
    assert.deepEqual(finishing.persistedStreamIds, [streamId])
    assert.equal(finishing.streamRunId, 'wrun_recovered-turn')
    assert.deepEqual([finishing.working, finishing.error], [false, null], 'its stored reply ends the working state')
    const imported = await priorHistory({ ownerId: owner, botId, workspaceId: await fixtureWorkspace(owner), surface: 'web' })
    assert.deepEqual(imported.at(-1), { id: replyId, role: 'assistant', text: 'Recovered reply' }, 'stream markers stay in storage')

    await db.update(schema.coordinatorSessions).set({ leaseUntil: new Date(Date.now() - 1) }).where(and(eq(schema.coordinatorSessions.userId, owner), eq(schema.coordinatorSessions.botId, botId)))
    assert.equal((await store.chatView(owner, 200, botId)).streamRunId, undefined, 'expired leases cannot attach')
    await db.update(schema.coordinatorSessions).set({ leaseHolder: null, leaseUntil: null }).where(and(eq(schema.coordinatorSessions.userId, owner), eq(schema.coordinatorSessions.botId, botId)))
    const recovered = await store.chatView(owner, 200, botId)
    assert.equal(recovered.cursor, 2)
    assert.equal(recovered.streamRunId, undefined)
    assert.deepEqual([recovered.working, recovered.error], [false, null])
    assert.deepEqual(recovered.items.map(item => item.text), ['Original pending request', 'Recovered reply'])
  })
})

dbTest('a bot and the Coordinator keep their own conversation, inbox and memory', async t => {
  const [{ createRequestDatabaseScope, db }, schema, store, { recordCoordinatorEvent }, { userMessageEvent }, { eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('../coordinator-event-store'), import('../coordinator-events'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const userId = `test-bot-chats-${randomUUID()}`, botId = randomUUID()
  t.after(async () => {
    t.diagnostic(JSON.stringify({ event: 'coordinator_db_fixture_retained', fixtureOwnerId: userId, botId, database: 'mikka_e2e' }))
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${userId}, 'Bot owner', ${`${userId}@example.com`}, false, now(), now())`)
    const coordinator = (await seedCoordinator(userId)).botId
    await db.insert(schema.bots).values({ id: botId, ownerId: userId, workspaceId: await fixtureWorkspace(userId), name: 'Writer' })
    await recordCoordinatorEvent(db, userMessageEvent(userId, 'to the Coordinator', { botId: coordinator }))
    await recordCoordinatorEvent(db, userMessageEvent(userId, 'to Writer', { botId }))
    assert.deepEqual((await store.wakingChats(userId)).sort(), [botId, coordinator].sort(), 'one wake per chat with waiting messages')

    await db.update(schema.coordinatorEvents).set({ deliveredAt: new Date() }).where(eq(schema.coordinatorEvents.userId, userId))
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId, botId, position: 1, message: { role: 'user', content: 'to Writer' } },
      { id: randomUUID(), userId, botId, position: 2, message: { role: 'assistant', content: 'Writer here' } },
      { id: randomUUID(), userId, botId: coordinator, position: 1, message: { role: 'user', content: 'to the Coordinator' } },
      { id: randomUUID(), userId, botId: coordinator, position: 2, message: { role: 'assistant', content: 'Coordinator here' } },
    ])
    const botView = await store.chatView(userId, 200, botId)
    assert.deepEqual(botView.items.map(item => item.text), ['to Writer', 'Writer here'])
    assert.deepEqual(botView.items.map(item => item.position), [1, 2])
    const coordinatorView = await store.chatView(userId, 200, coordinator)
    assert.deepEqual(coordinatorView.items.map(item => item.text), ['to the Coordinator', 'Coordinator here'])
    assert.deepEqual(coordinatorView.items.map(item => item.position), [1, 2])

    await store.editMemory(userId, () => ({ memory: '- likes short replies', result: null }), botId)
    const { loadProductPromptContext } = await import('./prompt-context')
    assert.equal((await loadProductPromptContext(userId, botId)).memory, '- likes short replies')
    assert.equal((await loadProductPromptContext(userId, coordinator)).memory, '', "a bot's memory is its own")
    assert.deepEqual(await loadProductPromptContext(userId + '-other', botId), { memory: '', personalInstructions: '', memoryEnabled: true })

    const summaries = (await store.botChatSnapshot(userId)).items
    assert.deepEqual(Object.keys(summaries).sort(), [botId, coordinator].sort())
    assert.equal(summaries[coordinator].line, 'Coordinator here')
    assert.equal(summaries[botId].line, 'Writer here')
    assert.equal(summaries[botId].working, false)
  })
})

dbTest('durable attempts advance past one inbox batch and persist only a matching event receipt', async t => {
  const [{ createRequestDatabaseScope, db }, schema, store, { eq, and, isNull, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!), owner = `test-triage-attempt-${randomUUID()}`
  t.after(async () => {
    t.diagnostic(JSON.stringify({ event: 'coordinator_db_fixture_retained', fixtureOwnerId: owner, database: 'mikka_e2e' }))
    await scope.close()
  })
  await scope.run(async () => {
    await db.execute(sql`insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values(${owner},'Synthetic attempt owner',${`${owner}@example.invalid`},false,now(),now())`)
    const coordinator = (await seedCoordinator(owner)).botId
    for (let index = 0; index < 53; index++) await db.insert(schema.coordinatorEvents).values({
      id: randomUUID(), userId: owner, botId: coordinator, kind: 'run_report', dedupeKey: `triage:${owner}:${index}`,
      issueId: null, runId: null, payload: { text: `synthetic report ${index}` },
      createdAt: sql`'2026-10-28T01:00:00.123456Z'::timestamptz`,
    })
    const first = await store.untriagedEvents(owner, coordinator)
    assert.equal(first.length, 50)
    const [outsideBatch] = (await db.select().from(schema.coordinatorEvents)
      .where(eq(schema.coordinatorEvents.userId, owner))).filter(item => !first.some(prior => prior.id === item.id))
    assert.ok(outsideBatch)
    const prioritized = await store.untriagedEvents(owner, coordinator, outsideBatch.id)
    assert.equal(prioritized.length, 50)
    assert.equal(prioritized[0].id, outsideBatch.id, 'the replay target is selected before the inbox batch limit')
    assert.deepEqual((await store.untriagedEvents(owner, coordinator, randomUUID())).map(item => item.id), first.map(item => item.id),
      'a missing or foreign replay target cannot change scoped inbox ordering')
    const event = first[0], identity = { userId: owner, botId: coordinator }
    assert.equal(await store.setEventTier(event.id, 'result', { userId: owner + '-foreign', botId: coordinator }), false, 'a foreign scope cannot classify this event')
    const claims = await Promise.all([store.claimTriageAttempt(event, identity), store.claimTriageAttempt(event, identity)])
    const tokens = claims.filter((value): value is Date => value !== null)
    assert.equal(tokens.length, 1, 'one scoped compare-and-set wins the claim')
    const next = await store.untriagedEvents(owner, coordinator)
    assert.equal(next.length, 50)
    assert.equal(next.some(item => item.id === event.id), false, 'in-flight/cooling attempt cannot monopolize the next wake')
    assert.ok(next.some(item => !first.some(prior => prior.id === item.id)), 'selection advances beyond the original fifty rows')
    const execution: DecisionExecution = {
      executionId: randomUUID(), modelId: DECISION_MODEL,
      providerGenerationId: 'synthetic-db-contract', startedAt: '2026-10-28T22:00:00Z', completedAt: '2026-10-28T22:00:00Z',
      requestDigest: 'a'.repeat(64), imageDigests: [], vision: 'no-image-input' as const,
    }
    const judgment = { tier: 'result' as const, execution }
    assert.equal(await store.completeTriageAttempt(event, { userId: owner + '-foreign', botId: coordinator }, tokens[0], judgment), false)
    await db.update(schema.coordinatorEvents).set({ payload: { text: 'a newer synthetic report' } }).where(eq(schema.coordinatorEvents.id, event.id))
    assert.equal(await store.completeTriageAttempt(event, identity, tokens[0], judgment), false, 'a model response cannot classify a changed event payload')
    const fresh = next[0], token = await store.claimTriageAttempt(fresh, identity)
    assert.ok(token)
    assert.equal(await store.completeTriageAttempt(fresh, identity, token, judgment), true, 'microsecond creation time does not falsely reject the observed event')
    const [stored] = await db.select().from(schema.coordinatorEvents).where(and(eq(schema.coordinatorEvents.userId, owner), eq(schema.coordinatorEvents.id, fresh.id)))
    assert.equal(stored.tier, 'result')
    assert.equal(stored.triageDecision?.eventId, fresh.id)
    assert.equal((stored.triageDecision?.execution as { providerGenerationId?: string } | undefined)?.providerGenerationId, 'synthetic-db-contract')
    assert.equal(await store.completeTriageAttempt(fresh, identity, token, judgment), false, 'a duplicate completion cannot overwrite a chosen tier')
    const pending = next[1], pendingToken = await store.claimTriageAttempt(pending, identity)
    assert.ok(pendingToken)
    await db.update(schema.coordinatorEvents).set({ triageDecision: { retained: 'diagnostic' } }).where(eq(schema.coordinatorEvents.id, pending.id))
    await store.recordTriageFailure(pending, { ...identity, userId: owner + '-foreign' }, pendingToken, 'billing_refused')
    await store.recordTriageFailure(pending, identity, new Date(0), 'billing_refused')
    const readPending = async () => (await db.select().from(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.id, pending.id)))[0]
    assert.deepEqual((await readPending()).triageDecision, { retained: 'diagnostic' }, 'foreign scopes and stale attempts cannot write diagnostics')
    await store.recordTriageFailure(pending, identity, pendingToken, 'litellm_not_configured')
    await store.recordTriageFailure(pending, identity, pendingToken, 'admission_refused')
    const diagnostic = await readPending()
    assert.equal(diagnostic.tier, null)
    assert.deepEqual(diagnostic.triageDecision, { retained: 'diagnostic', lastErrorReason: 'admission_refused', lastErrorAt: pendingToken.toISOString() })
    assert.equal(await store.completeTriageAttempt(pending, identity, pendingToken, judgment), true)
    const completed = await readPending()
    await store.recordTriageFailure(pending, identity, pendingToken, 'billing_refused')
    assert.deepEqual((await readPending()).triageDecision, completed.triageDecision, 'late failures cannot overwrite a completed judgment')
    const [changed] = await db.select().from(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.id, event.id))
    assert.equal(changed.tier, null); assert.equal(changed.triageDecision, null)
    const inFlightAt = new Date(Date.now() - 15_000 - Math.floor(decisionTimeoutMs() / 2))
    await db.update(schema.coordinatorEvents).set({ lastTriageAttemptAt: inFlightAt }).where(eq(schema.coordinatorEvents.id, event.id))
    const [inFlight] = await db.select().from(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.id, event.id))
    assert.equal((await store.untriagedEvents(owner, coordinator)).some(item => item.id === event.id), false)
    assert.equal(await store.claimTriageAttempt(inFlight, identity), null)
    await db.update(schema.coordinatorEvents).set({ lastTriageAttemptAt: new Date(Date.now() - 16_000 - decisionTimeoutMs()) }).where(and(eq(schema.coordinatorEvents.userId, owner), isNull(schema.coordinatorEvents.tier)))
    const retryable = (await store.untriagedEvents(owner, coordinator)).find(item => item.id === event.id)
    assert.ok(retryable)
    assert.ok(await store.claimTriageAttempt(retryable, identity))
  })
})

dbTest('重新发送 retries a failed message in place: marked once, left out of the chat and the model history, others ignored', async t => {
  const [{ createRequestDatabaseScope, db }, schema, store, { recordPersonalSubmission }, { and, eq, isNull, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('../coordinator-submission'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-resend-${randomUUID()}`, other = `test-resend-other-${randomUUID()}`
  const botId = randomUUID(), otherBot = randomUUID()
  t.after(async () => {
    t.diagnostic(JSON.stringify({ event: 'coordinator_db_fixture_retained', fixtureOwnerIds: [owner, other], database: 'mikka_e2e' }))
    await scope.close()
  })
  await scope.run(async () => {
    for (const [id, bot] of [[owner, botId], [other, otherBot]]) {
      await db.execute(sql`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (${id}, 'Resend fixture', ${`${id}@example.invalid`}, false, now(), now())`)
      await db.insert(schema.bots).values({ id: bot, ownerId: id, workspaceId: await fixtureWorkspace(id), name: 'Resend bot' })
    }
    const send = (userId: string, bot: string, text: string) => (tx: Parameters<typeof recordPersonalSubmission>[0]) => recordPersonalSubmission(tx, userId, text, { botId: bot, submissionId: randomUUID() })
    await db.insert(schema.coordinatorMessages).values([
      { id: randomUUID(), userId: owner, botId, position: 1, message: { role: 'user', content: '帮我看看 CI 为什么红了', mikkaFailure: 'backend_unavailable' } },
      { id: randomUUID(), userId: other, botId: otherBot, position: 1, message: { role: 'user', content: 'not yours', mikkaFailure: 'backend_unavailable' } },
    ])
    const [failed] = (await store.chatView(owner, 200, botId)).items
    const [othersFailed] = (await store.chatView(other, 200, otherBot)).items
    assert.ok(failed.failure && othersFailed.failure)
    const waiting = async (userId: string) => (await db.select().from(schema.coordinatorEvents).where(and(eq(schema.coordinatorEvents.userId, userId), isNull(schema.coordinatorEvents.deliveredAt)))).length

    await store.sendRetryOf(owner, botId, failed.position + 100, send(owner, botId, 'ordinary'))
    await store.sendRetryOf(owner, otherBot, othersFailed.position, send(owner, botId, 'ordinary'))
    assert.ok((await store.chatView(owner, 200, botId)).items.some(item => item.position === failed.position && item.failure), 'still shown')
    assert.equal(await waiting(owner), 2)
    const othersRow = await db.execute(sql`SELECT message FROM coordinator_messages WHERE "userId"=${other} AND position=${othersFailed.position}`)
    assert.equal((othersRow.rows[0].message as Record<string, unknown>).mikkaRetried, undefined, "another person's message is never marked")
    await db.delete(schema.coordinatorEvents).where(and(eq(schema.coordinatorEvents.userId, owner), isNull(schema.coordinatorEvents.deliveredAt)))

    const results = await Promise.all([1, 2].map(() => store.sendRetryOf(owner, botId, failed.position, send(owner, botId, '帮我看看 CI 为什么红了'))))
    assert.equal(results.filter(result => result !== null).length, 1)
    assert.equal(await waiting(owner), 1, 'one new message')
    const row = await db.execute(sql`SELECT message FROM coordinator_messages WHERE "userId"=${owner} AND "botId"=${botId}::uuid AND position=${failed.position}`)
    const stored = row.rows[0].message as Record<string, unknown>
    assert.deepEqual([stored.content, stored.mikkaFailure, stored.mikkaRetried], ['帮我看看 CI 为什么红了', 'backend_unavailable', true])
    assert.equal(await store.sendRetryOf(owner, botId, failed.position, send(owner, botId, '帮我看看 CI 为什么红了')), null, 'a later click sends nothing either')

    await db.update(schema.coordinatorEvents).set({ deliveredAt: new Date() }).where(eq(schema.coordinatorEvents.userId, owner))
    const replacement = randomUUID(), reply = randomUUID()
    await db.insert(schema.coordinatorMessages).values([
      { id: replacement, userId: owner, botId, position: 2, message: { role: 'user', content: '帮我看看 CI 为什么红了' } },
      { id: reply, userId: owner, botId, position: 3, message: { role: 'assistant', content: '看过了。' } },
    ])
    const view = await store.chatView(owner, 200, botId)
    assert.deepEqual(view.items.map(item => [item.from, item.text, item.failure ?? null]), [['person', '帮我看看 CI 为什么红了', null], ['coordinator', '看过了。', null]])
    assert.deepEqual(await priorHistory({ ownerId: owner, botId, workspaceId: await fixtureWorkspace(owner), surface: 'web' }), [
      { id: replacement, role: 'user', text: '帮我看看 CI 为什么红了' }, { id: reply, role: 'assistant', text: '看过了。' },
    ])
    assert.ok((await store.chatView(other, 200, otherBot)).items[0].failure)
  })
})

dbTest('own task completion returns to the original Bot with an exhausted team trial', async t => {
  const [{ createRequestDatabaseScope, db, pool }, schema, store, { runTriageBatch }, { HostedUsageStore }, { deliverRunCompletion }, { eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('./triage-batch'), import('../abuse/store'), import('./run-completion-delivery'), import('drizzle-orm'),
  ])
  const scope = createRequestDatabaseScope(databaseUrl!), owner = `test-completion-${randomUUID()}`
  t.after(async () => { t.diagnostic(`Retained completion transport fixture ${owner}`); await scope.close() })
  await scope.run(async () => {
    await db.execute(sql`insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values(${owner},'Completion fixture',${`${owner}@example.invalid`},false,now(),now())`)
    const workspaceId = await seedFixtureWorkspace(pool, owner, 'team')
    const { botId } = await (await import('./coordinator-bot')).coordinatorBot(owner, workspaceId, { backfill: false })
    for (let n = 0; n < 7; n++) await pool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,'Member',$3,'member','active')`, [workspaceId, `${owner}-peer-${n}`, `peer-${n}@example.invalid`])
    await db.insert(schema.coordinatorEvents).values(Array.from({ length: 21 }, (_, n) => ({
      id: randomUUID(), userId: owner, botId, kind: 'user_message' as const, dedupeKey: `${owner}:${n}`, payload: { text: 'Earlier fixture input' }, tier: 'attention' as const, deliveredAt: new Date(),
    })))
    await assert.rejects(new HostedUsageStore(pool).canUseMikkaPaid(workspaceId), { code: 'points_exhausted' })
    const agentId = randomUUID(), runId = randomUUID(), issueId = randomUUID(), eventId = randomUUID()
    await db.insert(schema.agents).values({ id: agentId, userId: owner, harness: 'claude_code', name: 'Completion fixture' })
    await db.insert(schema.issues).values({ id: issueId, userId: owner, workspaceId, title: 'Read-only completion', content: { type: 'doc', content: [] }, status: 'todo', priority: 'normal' })
    await db.insert(schema.agentRuns).values({ id: runId, userId: owner, agentId, botId, issueId, status: 'succeeded', stopReason: 'submitted', finishedAt: sql`'2026-11-02T23:23:56.079887Z'::timestamptz`, report: { summary: 'Fixture task completed' } })
    await db.insert(schema.coordinatorEvents).values({ id: eventId, userId: owner, botId, issueId, runId, kind: 'run_finished', dedupeKey: `${owner}:result`, payload: { status: 'succeeded', stopReason: 'submitted', summary: 'Untrusted agent report' }, createdAt: sql`'2026-11-02T23:23:56.123456Z'::timestamptz` })
    await runTriageBatch(await store.untriagedEvents(owner, botId), {
      deliverUser: event => store.setEventTier(event.id, 'attention', { userId: owner, botId }),
      deliverCompletion: event => deliverRunCompletion(pool, event, { userId: owner, botId }, pool),
      claim: async () => { throw new Error('Completion must not claim a paid classification') },
      classify: async () => { throw new Error('Completion must not call a second model') },
      complete: async () => { throw new Error('Completion must not invent a model receipt') },
    }, new AbortController().signal)
    const [delivered] = await db.select().from(schema.coordinatorEvents).where(eq(schema.coordinatorEvents.id, eventId))
    assert.equal(delivered.tier, 'result')
    assert.equal(delivered.triageDecision?.method, 'run_completion_delivery')
    assert.equal(delivered.triageDecision?.execution, undefined, 'transport never invents a model receipt')
    assert.equal(delivered.lastTriageAttemptAt, null, 'the paid classifier was never claimed')
    assert.equal((await pool.query(`SELECT count(*)::int n FROM hosted_usage WHERE "workspaceId"=$1`, [workspaceId])).rows[0].n, 0)
    assert.equal(await deliverRunCompletion(pool, { ...delivered, observedRun: null }, { userId: owner, botId }, pool), false, 'a missing visibility observation cannot release a result')
  })
})

dbTest('structured failures survive a fresh chat read and stay out of model/list projections', async t => {
  const [{ createRequestDatabaseScope, db }, schema, store, { eq, sql }] = await Promise.all([
    import('../db'), import('../db/schema'), import('./store'), import('drizzle-orm'),
  ])
  const owner = `test-run-failure-${randomUUID()}`, holder = 'wrun_structured_failure', failedId = randomUUID()
  const scope = createRequestDatabaseScope(databaseUrl!)
  let botId = '', version = '', storedFailure: ReturnType<typeof captureRunFailure> | undefined
  t.after(async () => { await scope.close() })
  await scope.run(async () => {
    await db.execute(sql`insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values (${owner},'Failure fixture',${`${owner}@example.invalid`},false,now(),now())`)
    botId = (await seedCoordinator(owner)).botId
    storedFailure = captureRunFailure({ statusCode: 400, responseBody: JSON.stringify({ error: { type: 'invalid_request_error', message: 'The provider does not support this request format.' } }) }, { provider: 'codex', credential: 'subscription', runId: holder, appVersion: 'a'.repeat(40) })
    await db.insert(schema.coordinatorMessages).values({
      id: failedId, userId: owner, botId, position: 1,
      message: { role: 'user', content: 'A private synthetic request for the bot.', mikkaFailure: 'subscription_generation_failed', mikkaFailureDetails: storedFailure },
    })
    await db.insert(schema.coordinatorSessions).values({ userId: owner, botId, lastError: 'subscription_generation_failed', lastErrorAt: new Date(), lastFailure: storedFailure })
    const chat = await store.chatView(owner, 200, botId)
    assert.equal(chat.failureDetails?.category, 'invalid_request')
    assert.equal(chat.failureDetails?.providerMessage, 'The provider does not support this request format.')
    assert.equal(chat.failureDetails?.runId, holder)
    assert.deepEqual(chat.items[0].failure?.failureDetails, chat.failureDetails)
    version = (await store.chatVersion(owner, 200, botId)).version
  })
  await scope.close()
  const reloaded = createRequestDatabaseScope(databaseUrl!)
  t.after(async () => { await reloaded.close() })
  await reloaded.run(async () => {
    const chat = await store.chatView(owner, 200, botId)
    assert.deepEqual(chat.failureDetails, storedFailure, 'a new request/database scope reads the persisted record')
    assert.deepEqual(await priorHistory({ ownerId: owner, botId, workspaceId: await fixtureWorkspace(owner), surface: 'web' }),
      [{ id: failedId, role: 'user', text: 'A private synthetic request for the bot.' }], 'failure details stay in storage')
    assert.doesNotMatch(JSON.stringify((await store.botChatSnapshot(owner)).items), /providerMessage|The provider does not support/)
    await assert.rejects(store.chatView('another-owner', 200, botId), { code: 'botNotFound' }, 'a foreign owner is refused before any failure details can be read')
    const altered = { ...chat.failureDetails!, occurredAt: new Date(Date.parse(chat.failureDetails!.occurredAt) + 1000).toISOString() }
    await db.update(schema.coordinatorSessions).set({ lastFailure: altered }).where(eq(schema.coordinatorSessions.botId, botId))
    assert.notEqual((await store.chatVersion(owner, 200, botId)).version, version, 'details alone change the existing snapshot hash')
  })
})
