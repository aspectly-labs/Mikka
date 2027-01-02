import assert from 'node:assert/strict'
import { seedAgent, seedBoundBot, seedWorkRun } from '../../tests/support/workspace-admin-db'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {disposableDatabase} from '../../tests/helpers/e2e-target.mjs'

const valid=disposableDatabase() && process.env.E2E_DATABASE_URL===process.env.MIKKA_DATABASE_URL && process.env.E2E_DATABASE_URL===process.env.DATABASE_URL
if(process.env.REQUIRE_DB==='1'&&!valid)throw new Error('Eve ownership tests require matching isolated loopback _e2e databases')
test('eve sessions keep Bot, Workspace, owner and surface authorization through native delivery and replay',{skip:!valid},async t=>{
  const {pool}=await import('../db')
  await pool.query(await readFile(new URL('../../drizzle/20261112030100_eve_sessions.sql',import.meta.url),'utf8'))
  const {assertEveScope,assertSessionScope,registerSession}=await import('./scope')
  const {projectTurnState}=await import('./projection')
  const workspaceId=randomUUID(),botId=randomUUID(),otherBot=randomUUID(),ownerId='eve-owner-'+randomUUID(),other='eve-other-'+randomUUID(),sessionId='wrun_'+randomUUID()
  const scope={ownerId,botId,workspaceId,surface:'web' as const}
  try{
    for(const owner of [ownerId,other])await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Eve owner fixture',$2,true,now(),now())`,[owner,owner+'@example.invalid'])
    await pool.query(`INSERT INTO mikka_workspaces(id,"userId",name)VALUES($1,$2,'Eve fixture')`,[workspaceId,ownerId])
    for(const owner of [ownerId,other])await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)VALUES($1,$2,'Owner',$3,'admin')`,[workspaceId,owner,owner+'@example.invalid'])
    for (const [id, owner] of [[botId,ownerId],[otherBot,other]]) await seedBoundBot(pool, workspaceId, owner, { id, name: 'Eve bot fixture' })
    await registerSession(scope,sessionId)
    await t.test('concurrent registrations agree on one session owner', async () => {
      const fresh = 'wrun_concurrent_' + randomUUID()
      const otherScope = { ...scope, ownerId: other, botId: otherBot }
      const inputs = [scope, otherScope, scope, otherScope]
      const results = await Promise.allSettled(inputs.map(input => registerSession(input, fresh)))
      const winner = (await pool.query('SELECT owner_id FROM eve_sessions WHERE session_id=$1', [fresh])).rows[0].owner_id
      for (const [i, result] of results.entries()) {
        if (inputs[i].ownerId === winner) assert.equal(result.status, 'fulfilled')
        else {
          assert.equal(result.status, 'rejected')
          assert.match(String(result.reason), /workspaceAccessDenied/)
        }
      }
    })
    await t.test('event ingress binds its session before delivering the complete report', async t => {
      const { mikkaEveChannel } = await import('./channel')
      const { internalEveAuthorization } = await import('./auth')
      const { conversationAddress } = await import('./scope')
      const { routes } = mikkaEveChannel()
      const route = routes.find(route => route.transport !== 'websocket' && route.path === '/eve/v1/mikka/events')
      assert.ok(route && route.transport !== 'websocket')
      t.mock.property(process, 'env', { ...process.env, MIKKA_API_INGRESS: '', MIKKA_EVE_HOST: '', BETTER_AUTH_SECRET: randomUUID() })
      const ingressScope = { ...scope, ownerId:other, botId:otherBot }
      for (const scheduled of [false, true]) {
        const id = 'wrun_' + randomUUID()
        const report = 'r'.repeat(scheduled ? 8000 : 8192)
        let eventId: string, scheduleId: string | undefined
        if (scheduled) {
          const { ScheduleStore } = await import('../schedules/store')
          const store = new ScheduleStore(pool,async(_owner,_workspace,work)=>work({role:'admin'}),async()=>null,async()=>{},()=>true)
          const actor = {...ingressScope,direct:true as const}
          const {schedule} = await store.command(actor,{action:'create',requestId:randomUUID(),definition:{
            title:'Read tasks',timing:{kind:'manual'},timezone:'UTC',misfire:'skip',maxLatenessMinutes:30,
            task:{kind:'agent_read',prompt:report,allowedActions:['list_issues']},
          }}) as {schedule:{id:string;version:number}}
          scheduleId = schedule.id
          await store.command(actor,{action:'run_now',scheduleId,version:schedule.version,requestId:randomUUID()})
          const claim = await store.claim()
          assert.ok(claim && claim.schedule_id === scheduleId)
          await store.execute(claim)
          eventId = (await pool.query('SELECT event_id FROM schedule_occurrences WHERE id=$1',[claim.id])).rows[0].event_id
        } else {
          eventId = randomUUID()
          await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload,tier,"deliveredAt")
            VALUES($1,$2,$3,'run_report',$4,$5,'attention',now())`, [eventId, other, otherBot, eventId, {text:report}])
        }
        try {
          const session = {
            id,
            async send(message: string, options: {idempotencyKey: string}) {
              if (scheduled) assert.equal(message,report)
              else assert.ok(message.includes(report), 'delivery includes the complete stored report')
              await assertSessionScope(ingressScope, id)
              assert.equal(options.idempotencyKey, 'mikka-event:' + eventId)
              return { sessionId: id, deliveryId: eventId }
            },
          }
          const args = {
            from(address: string) {
              assert.equal(address, conversationAddress(ingressScope) + (scheduled ? ':schedule:' + eventId : ''))
              return { create: async () => ({session}) }
            },
          } as unknown as Parameters<typeof route.handler>[1]
          const response = await route.handler(new Request('https://app.example/eve/v1/mikka/events', {
            method: 'POST', headers: {authorization:internalEveAuthorization(ingressScope)}, body:JSON.stringify({eventId}),
          }), args)
          assert.equal(response.status, 200)
          assert.deepEqual(await response.json(), {ok:true, sessionId:id, deliveryId:eventId})
        } finally {
          if (scheduleId) await pool.query('DELETE FROM user_schedules WHERE id=$1', [scheduleId])
          await pool.query('DELETE FROM coordinator_events WHERE id=$1', [eventId])
        }
      }
    })
    await t.test('a message composed under a different browser account is refused before its input is persisted', async () => {
      const { acceptEveMessage } = await import('./submission')
      const request = new Request('https://mikka.example.invalid/eve/v1/session/' + sessionId)
      await assert.rejects(acceptEveMessage(scope, 'Wrong account', { expectedOwnerId: other }, request), /workspaceAccessDenied/)
      const messages = await pool.query('SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2', [ownerId, botId])
      assert.equal(messages.rowCount, 0)
    })
    await t.test('known ids grant no cross-owner, cross-Bot or cross-surface access',async()=>{
      await assertSessionScope(scope,sessionId)
      for(const foreign of [{...scope,ownerId:other},{...scope,ownerId:other,botId:otherBot},{...scope,workspaceId:randomUUID()},{...scope,surface:'slack' as const}])await assert.rejects(assertSessionScope(foreign,sessionId))
      await assert.rejects(registerSession({...scope,ownerId:other,botId:otherBot},sessionId),/workspaceAccessDenied/)
    })
    await t.test('a queued message recovers the same native input once with references, skill and image kept separate', async t => {
      const { acceptEveMessage, deliverEveEvent } = await import('./submission')
      const { chatItems } = await import('../coordinator/context')
      const { createHash } = await import('node:crypto')
      const skill = 'release-check', body = 'Review the release notes'
      await pool.query(`INSERT INTO personal_skills(id,user_id,name,source,slug,source_kind,source_revision,source_path,body,sha256)
        VALUES ($1,$2,$3,'skills.sh',$3,'skills.sh','rev-1','SKILL.md',$4,$5)`,
      [randomUUID(), ownerId, skill, body, createHash('sha256').update(body).digest('hex')])
      const text = '  $release-check @bot\nCheck the latest release.  '
      const quote = { artifactId: randomUUID(), version: 2, kind: 'text', text: 'Quoted source' }
      const runId = await seedWorkRun(pool, { userId: ownerId, workspaceId, botId, agentId: await seedAgent(pool, ownerId) })
      await pool.query(`INSERT INTO artifacts(id,"userId","workspaceId","runId",kind,title,"latestVersion")
        VALUES($1,$2,$3,$4,'markdown','Release',3)`, [quote.artifactId, ownerId, workspaceId, runId])
      for (const [index, value] of ['Earlier', '# Release\nQuoted source', 'Latest'].entries()) {
        await pool.query(`INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName")
          VALUES($1,$2,$3,'fixture',$4,$5,$6,'Fixture')`, [randomUUID(), quote.artifactId, index + 1, value, createHash('sha256').update(value).digest('hex'), value.length])
      }
      const notes = [{ n: 1, kind: 'element', url: 'https://example.test/review', label: 'Review', note: 'One note' }]
      const mentions = [{ kind: 'skill', id: skill, start: 2, end: 16 }, { kind: 'bot', id: botId, start: 17, end: 21 }]
      const message = [
        { type: 'text', text }, { type: 'file', data: 'data:image/jpeg;base64,/9j/', mediaType: 'image/jpeg' },
      ] as const
      const submissionId = randomUUID()
      const request = (id: string = submissionId) => new Request('https://app.example/eve/v1/session/' + sessionId, { headers: { 'x-mikka-submission-id': id } })
      for (const change of [{ version: 1 }, { version: 4 }, { text: 'Latest' }, { artifactId: randomUUID() }]) {
        await assert.rejects(acceptEveMessage(scope, message, { quote: { ...quote, ...change } }, request()), /referenceBroken/)
      }
      await assert.rejects(acceptEveMessage({ ...scope, ownerId: other, botId: otherBot }, message, { quote }, request()), /referenceBroken/)
      const peer = await seedBoundBot(pool, workspaceId, ownerId)
      await assert.rejects(acceptEveMessage({ ...scope, botId: peer }, message, { quote }, request()), /referenceBroken/)
      const accepted = await acceptEveMessage(scope, message, { quote, notes, mentions }, request(), undefined, sessionId)
      const { eventId } = accepted
      const { rows: [event] } = await pool.query('SELECT payload FROM coordinator_events WHERE id=$1', [eventId])
      assert.equal(event.payload.text, text)
      assert.deepEqual(event.payload.notes, notes)
      assert.deepEqual(event.payload.quote, quote)
      assert.deepEqual(event.payload.mentions, mentions)
      assert.equal(accepted.context.filter(entry => entry.includes(skill)).length, 1)
      assert.equal(accepted.context.filter(entry => entry.includes('Eve bot fixture')).length, 1)
      assert.ok(accepted.context.every(entry => !entry.includes('Check the latest release.')))
      await pool.query('DELETE FROM artifacts WHERE id=$1', [quote.artifactId])
      const replay = () => acceptEveMessage(scope, message, { quote, notes, mentions }, request(), undefined, sessionId)
      assert.equal((await replay()).eventId, eventId)
      await assert.rejects(acceptEveMessage({ ...scope, workspaceId: randomUUID() }, message, { quote, notes, mentions }, request(), undefined, sessionId), /workspaceAccessDenied/)
      await assert.rejects(acceptEveMessage(scope, message, { quote: { ...quote, text: 'Changed' }, notes, mentions }, request(), undefined, sessionId), /submissionConflict/)
      await assert.rejects(acceptEveMessage(scope, message, { quote, notes: [], mentions }, request(), undefined, sessionId), /submissionConflict/)
      await assert.rejects(acceptEveMessage(scope, message, { quote, notes, mentions }, request(randomUUID()), undefined, sessionId), /referenceBroken/)
      const receipt = { sessionId, deliveryId: randomUUID() }
      const send = t.mock.fn(async (content: unknown, options: { context: string[]; idempotencyKey: string }) => {
        assert.deepEqual(content, message)
        assert.equal(options.idempotencyKey, submissionId)
        assert.deepEqual(options.context, accepted.context)
        assert.equal((await recover()).deferred, true)
        return receipt
      })
      const recover = (id = sessionId) => deliverEveEvent(scope, { id, send } as unknown as Parameters<typeof deliverEveEvent>[1], eventId, null)
      assert.equal((await recover('wrun_' + randomUUID())).deferred, true)
      assert.deepEqual(await recover(), receipt)
      assert.equal((await replay()).eventId, eventId)
      assert.equal((await recover()).deferred, true)
      assert.equal(send.mock.callCount(), 1)
      const { rows } = await pool.query(`SELECT position,message,"createdAt" FROM coordinator_messages
        WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3`, [ownerId, botId, eventId])
      const [item] = chatItems(rows)
      assert.deepEqual([item.text, item.quote, item.notes, item.images], [text, quote, notes, 1])
    })
    await t.test('a stale session settlement cannot clear the active user session; mirror commits once',async()=>{
      await registerSession(scope,'wrun_stale_'+sessionId)
      await projectTurnState(scope,sessionId,'user-turn',true)
      await projectTurnState(scope,'wrun_stale_'+sessionId,'old-turn',false)
      assert.equal((await pool.query('SELECT "leaseHolder" FROM coordinator_sessions WHERE "userId"=$1 AND "botId"=$2',[ownerId,botId])).rows[0].leaseHolder,sessionId)
      const message=[{role:'assistant',content:'Native eve reply',mikkaStreamId:`eve:${sessionId}:user-turn`}]
      await projectTurnState(scope,sessionId,'user-turn',false,message)
      await projectTurnState(scope,sessionId,'user-turn',false,message)
      assert.equal((await pool.query('SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND message->>\'content\'=\'Native eve reply\'',[ownerId])).rowCount,1)
    })
    await t.test('membership revocation removes existing session authority',async()=>{
      await pool.query('UPDATE mikka_workspace_members SET status=\'inactive\' WHERE "workspaceId"=$1 AND "userId"=$2',[workspaceId,ownerId])
      await assert.rejects(assertEveScope(scope))
      await assert.rejects(assertSessionScope(scope,sessionId))
    })
    await t.test('two Bots can plan concurrently while each keeps its turn separate', async () => {
      const { seedCoordinator } = await import('../../tests/support/coordinator-bot')
      const personal = await seedCoordinator(other)
      const peerBot = randomUUID()
      const first = { ...scope, ...personal, ownerId: other }
      const peer = { ...first, botId: peerBot }
      const firstSession = 'wrun_' + randomUUID()
      const peerSession = 'wrun_' + randomUUID()
      try {
        await seedBoundBot(pool, personal.workspaceId, other, { id: peerBot, name: 'Planning peer' })
        await Promise.all([registerSession(first, firstSession), registerSession(peer, peerSession)])
        const { acceptEveMessage } = await import('./submission')
        const { readEveTurnSource } = await import('./turn-source')
        const send = (target: typeof first, message: string, policy?: 'steer', context = {}) =>
          acceptEveMessage(target, message, context, new Request('https://app.example/eve/v1/session'), policy)
        await assert.rejects(send(first, '/plan'), /messageRequired/)
        await assert.rejects(send(first, '/plan Review the release', 'steer'), /validationGeneric/)
        await assert.rejects(send(first, '/plan Review the release', undefined, { taskTitle: 'Conflicting task' }), /validationGeneric/)
        const [a, b, normal] = await Promise.all([
          send(first, '/plan Review the release'),
          send(peer, '/plan Review the onboarding flow'),
          send(peer, 'Continue the onboarding work'),
        ])
        const bindings = [
          { sessionId: firstSession, turnId: 'plan_a', source: a, scope: first, expected: true },
          { sessionId: peerSession, turnId: 'plan_b', source: b, scope: peer, expected: true },
          { sessionId: peerSession, turnId: 'normal_b', source: normal, scope: peer, expected: false },
        ]
        await Promise.all(bindings.map(async binding => {
          await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)',
            [binding.sessionId, binding.turnId, binding.source.eventId])
          assert.equal((await readEveTurnSource(binding.scope, binding)).planMode, binding.expected)
        }))
        await assert.rejects(readEveTurnSource(first, bindings[1]!), /notFound/)
        assert.equal((await pool.query('SELECT 1 FROM coordinator_events WHERE "botId"=$1', [first.botId])).rowCount, 1)
      } finally {
        await pool.query('DELETE FROM bots WHERE id=ANY($1::uuid[])', [[first.botId, peerBot]])
        await pool.query('DELETE FROM mikka_workspaces WHERE id=$1', [personal.workspaceId])
      }
    })
  }finally{
    await pool.query('DELETE FROM bots WHERE id=ANY($1::uuid[])',[[botId,otherBot]])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1',[workspaceId])
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[[ownerId,other]])
  }
})
