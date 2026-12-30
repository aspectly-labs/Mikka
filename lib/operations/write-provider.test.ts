import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { ComposioActionClient } from '../composio-actions'
import { composioWriteProvider } from './write-provider'
import { channelSnapshot, calendarSnapshot } from './write-target'
const channel = { id:'G024BE91L',is_member:true,is_archived:false,is_im:false,is_mpim:false,is_channel:false,is_group:true,is_private:true }
const single = { id:'event-one',etag:'"v1"',eventType:'default',status:'confirmed',organizer:{self:true,email:'synthetic@example.invalid'},start:{date:'2027-01-01'},end:{date:'2027-01-02'},attendees:[{email:'guest@example.invalid'}] }
test('Slack snapshots preserve supported conversation facts without deciding their meaning',()=>{
 for(const patch of [{},{is_mpim:true},{is_im:true},{is_member:false},{is_archived:true},{is_private:false}]) assert.equal(channelSnapshot({...channel,...patch},channel.id).targetId,channel.id)
 assert.throws(()=>channelSnapshot({...channel,id:'different'},channel.id),/integrationTargetUnavailable/)
 assert.throws(()=>channelSnapshot({...channel,is_im:'invalid'},channel.id),/integrationTargetUnavailable/)
})
test('Calendar snapshots pin ID and ETag while retaining event facts',()=>{
 for(const patch of [{},{recurrence:['RRULE:FREQ=DAILY']},{recurringEventId:'master'},{eventType:'focusTime'},{organizer:{email:'other@example.invalid'}}]) assert.equal(calendarSnapshot({...single,...patch},'event-one','externalOnly').etag,'"v1"')
 for(const patch of [{etag:undefined},{etag:'*'},{id:'wrong'}]) assert.throws(()=>calendarSnapshot({...single,...patch},'event-one','none'),/integrationTargetUnavailable/)
})

test('missing Composio configuration blocks a new write and leaves readback unknown', async () => {
  const provider = composioWriteProvider(null, 'send_slack_message')
  const payload = { channel: channel.id, text: 'Fixture' }
  await assert.rejects(provider.prepare('owner', payload), /composioNotConfigured/)
  assert.equal(await provider.lookup({ ownerId: 'owner', accountId: 'bound', version: 'slack-message-metadata-v1', payload, idempotencyKey: 'stable' }), null)
})

test('Notion authorizes the bound page before SDK processing and immediately before the append', async () => {
  const page = randomUUID(), payload = { page_id: page, text: 'One paragraph' }
  const controller = new AbortController()
  const calls: string[] = []
  let accountId = 'bound', target = page.replaceAll('-', ''), archived = false, revoked = false
  let preflight = () => {}
  const client = {
    connectedAccounts: { list: async ({ userIds, toolkitSlugs }: { userIds: string[]; toolkitSlugs: string[] }) => {
      calls.push('accounts')
      assert.deepEqual([userIds, toolkitSlugs], [['owner'], ['notion']])
      return { items: [{ id: accountId, toolkit: { slug: 'notion' }, status: 'ACTIVE', isDisabled: false }] }
    } },
    tools: {
      getRawComposioToolBySlug: async (slug: string) => slug === 'NOTION_APPEND_BLOCK_CHILDREN'
        ? { version: 'write-v1', tags: ['openWorldHint'] } : { version: 'read-v1' },
      execute: async (slug: string, params: Record<string, unknown>, options?: { signal: AbortSignal; beforeExecute: (value: unknown) => Promise<unknown> }) => {
        assert.equal(params.userId, 'owner')
        assert.equal(params.connectedAccountId, 'bound')
        if (slug === 'NOTION_RETRIEVE_PAGE') {
          calls.push('page')
          assert.equal(params.version, 'read-v1')
          assert.deepEqual(params.arguments, { page_id: page })
          return { successful: true, data: { response_data: { id: target, archived } } }
        }
        calls.push('sdk')
        assert.equal(slug, 'NOTION_APPEND_BLOCK_CHILDREN')
        assert.equal(params.version, 'write-v1')
        assert.deepEqual(params.arguments, {
          block_id: page, children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: payload.text } }] } }],
        })
        assert.equal(options?.signal, controller.signal)
        preflight()
        assert.equal(await options!.beforeExecute({ params }), params)
        calls.push('append')
        return { successful: true, data: { results: [{ id: 'new-block' }] } }
      },
    },
  } as unknown as ComposioActionClient
  const provider = composioWriteProvider(client, 'append_notion_paragraph')
  const selected = await provider.prepare('owner', payload)
  assert.deepEqual([selected.tool, selected.annotations, selected.version], ['NOTION_APPEND_BLOCK_CHILDREN', ['openWorldHint'], 'write-v1'])
  const args = { ownerId: 'owner', ...selected, payload, approvalContext: selected.context ?? null, idempotencyKey: 'stable', signal: controller.signal,
    beforeSend: async () => { calls.push('authorize'); if (revoked) throw Error('revoked') } }
  calls.length = 0
  assert.equal((await provider.execute(args)).providerObjectId, 'new-block')
  const check = ['authorize', 'accounts', 'page', 'authorize']
  assert.deepEqual(calls, [...check, 'sdk', ...check, 'append'])
  assert.equal(await provider.lookup(args), null)

  calls.length = 0
  target = 'other'
  await assert.rejects(provider.prepare('owner', payload), /integrationTargetUnavailable/)
  target = page
  archived = true
  await assert.rejects(provider.execute(args), /integrationTargetUnavailable/)
  assert.ok(!calls.includes('sdk'))
  archived = false
  preflight = () => { archived = true }
  await assert.rejects(provider.execute(args), /integrationTargetUnavailable/)
  archived = false
  preflight = () => { accountId = 'replacement' }
  await assert.rejects(provider.execute(args), /integrationAccountUnavailable/)
  accountId = 'bound'
  preflight = () => { revoked = true }
  await assert.rejects(provider.execute(args), /revoked/)
  revoked = false
  preflight = () => controller.abort()
  await assert.rejects(provider.execute(args), { name: 'AbortError' })
  assert.ok(!calls.includes('append'))
})
