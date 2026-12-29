import assert from 'node:assert/strict'
import test from 'node:test'
import type { ComposioActionClient } from '../composio-actions'
import { readSlackConversation } from './slack-conversation-read'
import { composioWriteProvider } from './write-provider'
import { SLACK_DELIVERY_CONTRACT } from './slack-delivery'
import { snapshotDigest } from './write-target'

test('Slack adapter fixes the documented endpoint and account; malformed and foreign responses fail closed',async()=>{
 let response:unknown={status:200,data:{ok:true,channel:{id:'D12345678',is_im:true,user:'U12345678'}}}
 const calls:unknown[]=[]
 const client={tools:{proxyExecute:async (input:unknown)=>{calls.push(input);return response}}} as unknown as ComposioActionClient
 assert.equal((await readSlackConversation(client, 'owner','account','D12345678')).is_im,true)
 assert.deepEqual(calls,[{endpoint:'/conversations.info',method:'GET',userId:'owner',connectedAccountId:'account',parameters:[{in:'query',name:'channel',value:'D12345678'}]}])
 for(const bad of [{status:403,data:{ok:true,channel:{id:'D12345678'}}},{status:200,data:{ok:false}},{status:200,data:{ok:true,channel:{id:'D87654321'}}}]) {
  response=bad;await assert.rejects(readSlackConversation(client, 'owner','account','D12345678'),/integrationTargetUnavailable/)
 }
})

test('Slack sends only the prepared conversation, through the metadata contract and under fresh authority', async () => {
  const payload = { channel: 'D12345678', text: '<!channel> & literal' }
  const signal = new AbortController().signal
  const calls: string[] = []
  let name = 'original', revoked = false, revokeDuringRead = false
  const client = {
    connectedAccounts: { list: async () => {
      calls.push('accounts')
      return { items: [{ id: 'account', toolkit: { slug: 'slack' }, status: 'ACTIVE', isDisabled: false }] }
    } },
    tools: {
      getRawComposioToolBySlug: async () => ({ version: 'write-v1' }),
      proxyExecute: async (request: { endpoint: string; body?: unknown }, options?: { signal: AbortSignal }) => {
        calls.push(request.endpoint)
        if (request.endpoint === '/conversations.info') {
          if (revokeDuringRead) revoked = true
          return { status: 200, data: { ok: true, channel: { id: payload.channel, is_im: true, user: 'U12345678', name } } }
        }
        if (request.endpoint === '/chat.getPermalink') return { status: 200, data: { ok: false } }
        assert.equal(request.endpoint, '/chat.postMessage')
        assert.equal(options?.signal, signal)
        assert.deepEqual(request.body, { ...payload, metadata: {
          event_type: 'mikka_operation', event_payload: { operation_key: 'stable', payload_digest: snapshotDigest(payload) },
        } })
        return { status: 200, data: { ok: true, channel: payload.channel, ts: '123.456' } }
      },
    },
  } as unknown as ComposioActionClient
  const provider = composioWriteProvider(client, 'send_slack_message')
  const selected = await provider.prepare('owner', payload)
  assert.equal(selected.accountId, 'account')
  assert.equal(selected.version, SLACK_DELIVERY_CONTRACT)
  assert.equal(selected.context?.readContract, 'slack-conversations-info-v1')
  assert.equal(selected.context?.is_im, true)
  const args = { ownerId: 'owner', ...selected, payload, approvalContext: selected.context ?? null, idempotencyKey: 'stable', signal,
    beforeSend: async () => { calls.push('authorize'); if (revoked) throw Error('revoked') } }
  calls.length = 0
  await assert.rejects(provider.execute({ ...args, version: 'write-v1' }), /integrationActionVersionUnavailable/)
  assert.equal(await provider.lookup({ ...args, version: 'write-v1' }), null)
  assert.deepEqual(calls, [])
  assert.equal((await provider.execute(args)).providerObjectId, '123.456')
  assert.deepEqual(calls, ['authorize', 'accounts', '/conversations.info', 'authorize', '/chat.postMessage', '/chat.getPermalink'])

  calls.length = 0
  name = 'changed'
  await assert.rejects(provider.execute(args), /operationTargetChanged/)
  assert.deepEqual(calls, ['authorize', 'accounts', '/conversations.info'])
  calls.length = 0
  name = 'original'
  revokeDuringRead = true
  await assert.rejects(provider.execute(args), /revoked/)
  assert.deepEqual(calls, ['authorize', 'accounts', '/conversations.info', 'authorize'])
  calls.length = 0
  await assert.rejects(provider.execute(args), /revoked/)
  assert.deepEqual(calls, ['authorize'])
})
