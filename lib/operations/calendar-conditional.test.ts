import assert from 'node:assert/strict'
import test from 'node:test'
import { deleteCalendarEvent } from './calendar-conditional'
import type { ComposioActionClient } from '../composio-actions'
import { composioWriteProvider } from './write-provider'

test('conditional calendar transport pins account and ETag and fences immediately before send', async () => {
 const calls:unknown[][]=[]; const signal=new AbortController().signal
 const client={ tools:{ proxyExecute:async (...args:unknown[])=>{calls.push(args);return {status:204}}} } as unknown as ComposioActionClient
 const input={ownerId:'owner',accountId:'account',eventId:'event/segment',ifMatch:'"etag"',sendUpdates:'all' as const,signal,beforeSend:async()=>{calls.push(['fence'])}}
 await deleteCalendarEvent(client, input)
 assert.deepEqual(calls,[['fence'],[{endpoint:'/calendars/primary/events/event%2Fsegment',method:'DELETE',userId:'owner',connectedAccountId:'account',parameters:[{in:'header',name:'If-Match',value:'"etag"'},{in:'query',name:'sendUpdates',value:'all'}]},{signal}]])
 calls.length=0
 await assert.rejects(deleteCalendarEvent(client, {...input,beforeSend:async()=>{throw Error('revoked')}}),/revoked/)
 assert.deepEqual(calls,[])
 await assert.rejects(deleteCalendarEvent(client, {...input,ifMatch:'*'}),/integrationConditionalWriteUnavailable/)
 assert.deepEqual(calls,[])
})

test('Calendar checks authority around the current owner and event before a single conditional delete', async () => {
  const payload = { event_id: 'fixture-event', send_updates: 'externalOnly' }
  const calls: string[] = []
  let event = { id: payload.event_id, etag: '"fixed"', status: 'confirmed' }
  let revoked = false, revokeDuringRead = false, status = 204
  const client = {
    connectedAccounts: { list: async ({ userIds, toolkitSlugs }: { userIds: string[]; toolkitSlugs: string[] }) => {
      calls.push('accounts')
      assert.deepEqual([userIds, toolkitSlugs], [['owner'], ['googlecalendar']])
      return { items: [{ id: 'account', toolkit: { slug: 'googlecalendar' }, status: 'ACTIVE', isDisabled: false }] }
    } },
    tools: {
      getRawComposioToolBySlug: async (slug: string) => slug === 'GOOGLECALENDAR_DELETE_EVENT'
        ? { version: 'delete-v1', tags: ['destructiveHint', 'idempotentHint'] } : { version: 'get-v1' },
      execute: async (slug: string, params: unknown) => {
        calls.push('event')
        assert.equal(slug, 'GOOGLECALENDAR_EVENTS_GET')
        assert.deepEqual(params, { userId: 'owner', connectedAccountId: 'account', version: 'get-v1', arguments: { calendar_id: 'primary', event_id: payload.event_id } })
        if (revokeDuringRead) revoked = true
        return { successful: true, data: event }
      },
      proxyExecute: async (params: { method: string; parameters: unknown[] }) => {
        calls.push(params.method)
        assert.deepEqual(params.parameters, [
          { in: 'header', name: 'If-Match', value: '"fixed"' },
          { in: 'query', name: 'sendUpdates', value: 'externalOnly' },
        ])
        return { status }
      },
    },
  } as unknown as ComposioActionClient
  const provider = composioWriteProvider(client, 'cancel_calendar_event')
  const selected = await provider.prepare('owner', payload)
  assert.deepEqual([selected.tool, selected.annotations, selected.version], ['GOOGLECALENDAR_DELETE_EVENT', ['destructiveHint', 'idempotentHint'], 'delete-v1'])
  const args = { ownerId: 'owner', ...selected, payload, approvalContext: selected.context ?? null, idempotencyKey: 'stable', signal: new AbortController().signal,
    beforeSend: async () => { calls.push('authorize'); if (revoked) throw Error('revoked') } }
  calls.length = 0
  assert.equal((await provider.execute(args)).providerObjectId, payload.event_id)
  assert.deepEqual(calls, ['authorize', 'accounts', 'event', 'authorize', 'DELETE'])
  assert.equal(await provider.lookup(args), null)

  calls.length = 0
  status = 412
  await assert.rejects(provider.execute(args), /operationUncertain/)
  assert.deepEqual(calls, ['authorize', 'accounts', 'event', 'authorize', 'DELETE'])
  calls.length = 0
  event = { ...event, id: 'fixtureevent' }
  await assert.rejects(provider.prepare('owner', payload), /integrationTargetUnavailable/)
  event = { ...event, id: payload.event_id, etag: '"new"' }
  await assert.rejects(provider.execute(args), /operationTargetChanged/)
  event = { ...event, etag: '"fixed"' }
  revokeDuringRead = true
  await assert.rejects(provider.execute(args), /revoked/)
  assert.ok(!calls.includes('DELETE'))
})
