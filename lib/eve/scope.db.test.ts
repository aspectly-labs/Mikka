import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {disposableDatabase} from '../../tests/helpers/e2e-target.mjs'

const valid=disposableDatabase() && process.env.E2E_DATABASE_URL===process.env.MIKKA_DATABASE_URL && process.env.E2E_DATABASE_URL===process.env.DATABASE_URL
if(process.env.REQUIRE_DB==='1'&&!valid)throw new Error('Eve ownership tests require matching isolated loopback _e2e databases')
test('eve sessions keep Bot, Workspace, owner and surface authorization after import and replay',{skip:!valid},async t=>{
  const {pool}=await import('../db')
  await pool.query(await readFile(new URL('../../drizzle/20261112030100_eve_sessions.sql',import.meta.url),'utf8'))
  const {assertEveScope,assertSessionScope,registerSession}=await import('./scope')
  const {priorHistory}=await import('./history')
  const {projectTurnState}=await import('./projection')
  const workspaceId=randomUUID(),botId=randomUUID(),otherBot=randomUUID(),ownerId='eve-owner-'+randomUUID(),other='eve-other-'+randomUUID(),sessionId='wrun_'+randomUUID()
  const scope={ownerId,botId,workspaceId,surface:'web' as const}
  try{
    for(const owner of [ownerId,other])await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Eve owner fixture',$2,true,now(),now())`,[owner,owner+'@example.invalid'])
    await pool.query(`INSERT INTO mikka_workspaces(id,"userId",name)VALUES($1,$2,'Eve fixture')`,[workspaceId,ownerId])
    for(const owner of [ownerId,other])await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)VALUES($1,$2,'Owner',$3,'admin')`,[workspaceId,owner,owner+'@example.invalid'])
    for(const [id,owner]of [[botId,ownerId],[otherBot,other]])await pool.query('INSERT INTO bots(id,"ownerId","workspaceId",name)VALUES($1,$2,$3,\'Eve bot fixture\')',[id,owner,workspaceId])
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
      for (const scheduled of [false, true]) {
        const eventId = randomUUID(), id = 'wrun_' + randomUUID()
        const report = 'r'.repeat(8192)
        await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload,tier,"deliveredAt")
          VALUES($1,$2,$3,'run_report',$4,$5,'attention',now())`, [eventId, ownerId, botId, eventId, scheduled ? {source:'schedule_due', text:report} : {text:report}])
        try {
          const session = {
            id,
            async send(message: string, options: {idempotencyKey: string}) {
              assert.ok(message.includes(report), 'delivery includes the complete stored report')
              await assertSessionScope(scope, id)
              assert.equal(options.idempotencyKey, 'mikka-event:' + eventId)
              return { sessionId: id, deliveryId: eventId }
            },
          }
          const args = {
            from(address: string) {
              assert.equal(address, conversationAddress(scope) + (scheduled ? ':schedule:' + eventId : ''))
              return { create: async () => ({session}) }
            },
          } as unknown as Parameters<typeof route.handler>[1]
          const response = await route.handler(new Request('https://app.example/eve/v1/mikka/events', {
            method: 'POST', headers: {authorization:internalEveAuthorization(scope)}, body:JSON.stringify({eventId}),
          }), args)
          assert.equal(response.status, 200)
          assert.deepEqual(await response.json(), {ok:true, sessionId:id, deliveryId:eventId})
        } finally {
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
    await t.test('Web history imports only current user and assistant text and leaves stored messages intact', async () => {
      const {scheduleChatMessage}=await import('../schedules/chat-result')
      const excluded = 'private tool result '.repeat(512)
      const history = [
        {role:'user', content:'  Original request  ', metadata:excluded},
        {role:'assistant', content:[null, {type:'text',text:'First'}, {type:'image', data:excluded}, {type:'text',text:42}, {type:'text',text:''}, {type:'text',text:'Last'}]},
        {role:'tool', content:[{type:'tool-result',output:excluded}]},
        {role:'assistant', content:'  '},
        {role:'user', content:{text:'not a text part'}},
        {role:'user', content:'Again', mikkaFailure:'turn_failed'},
        {role:'user', content:'Again', mikkaRetried:false},
        {role:'user', content:'Again', mikkaRetried:'true'},
        {role:'user', content:'Again', mikkaRetried:null},
        {role:'assistant', content:'Reply', mikkaRetried:true},
        {role:'user', content:'Old request', mikkaFailure:'turn_failed', mikkaRetried:true},
        {role:'user', content:excluded, mikkaSuperseded:null},
        {role:'assistant', content:excluded, mikkaSuperseded:randomUUID()},
        {role:'system', content:excluded},
        scheduleChatMessage('Status only', 'skipped', null),
      ]
      const ids = history.map(() => randomUUID())
      for (const [index, message] of history.entries()) {
        await pool.query('INSERT INTO coordinator_messages(id,"userId","botId",position,message)VALUES($1,$2,$3,$4,$5)',[ids[index],ownerId,botId,index+1,message])
      }
      const imported = await priorHistory(scope)
      assert.deepEqual(imported, [
        {id:ids[0], role:'user', text:'  Original request  '},
        {id:ids[1], role:'assistant', text:'First\n\nLast'},
        ...ids.slice(5,9).map(id => ({id, role:'user', text:'Again'})),
        {id:ids[9], role:'assistant', text:'Reply'},
      ])
      assert.deepEqual(await priorHistory({...scope,ownerId:other}),[])
      assert.deepEqual(await priorHistory({...scope,botId:otherBot}),[])
      assert.deepEqual(await priorHistory({...scope,surface:'slack'}),[])
      assert.deepEqual(await priorHistory({...scope,surface:'factory'}),[])
      assert.deepEqual((await pool.query('SELECT message FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2 ORDER BY position',[ownerId,botId])).rows.map(row => row.message), history)
    })
    await t.test('only the claimant sends a queued message, even when recovery races the receipt', async t => {
      const { deliverEveEvent } = await import('./submission')
      const { recordPersonalSubmission } = await import('../coordinator-submission')
      const { db } = await import('../db')
      const { eventId } = await recordPersonalSubmission(db, ownerId, 'Check the latest run', { botId, submissionId: randomUUID() })
      const receipt = { sessionId, deliveryId: randomUUID() }
      const send = t.mock.fn(async () => receipt)
      send.mock.mockImplementationOnce(async () => {
        assert.equal((await recover()).deferred, true)
        return receipt
      })
      const recover = (id = sessionId) => deliverEveEvent(scope, { id, send } as unknown as Parameters<typeof deliverEveEvent>[1], eventId, null)
      assert.equal((await recover('wrun_' + randomUUID())).deferred, true)
      assert.deepEqual(await recover(), receipt)
      assert.equal((await recover()).deferred, true)
      assert.equal(send.mock.callCount(), 1)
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
        await pool.query(`INSERT INTO bots(id,"ownerId","workspaceId",name)VALUES($1,$2,$3,'Planning peer')`, [peerBot, other, personal.workspaceId])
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
