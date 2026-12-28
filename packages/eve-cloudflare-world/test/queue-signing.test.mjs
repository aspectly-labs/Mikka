import { expect, test } from 'vitest'
import { consumeWorldQueue } from '../src/queue-transport.mjs'
import { authenticateDelivery } from '../src/queue-auth.mjs'

// Production Secrets Store keeps the typed key. Earlier staging stored bare
// PKCS8 base64; both must reach the same authenticated executor boundary.
test.each(['eve', 'business'].flatMap(workload => ['typed', 'bare'].map(format => ({ workload, format }))))(
  'delivers $workload queue entries with a $format Ed25519 Secrets Store key', async ({ workload, format }) => {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
    const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
    const publicKey = 'ed25519-public:' + Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64')
    const revision = 'aaa1111-10-1'
    const body = JSON.stringify({ messageId: 'signing-regression', queueName: '__wkf_workflow_session' })
    let delivered = 0, acknowledged = 0, retried = 0
    const env = {
      WORLD_WORKLOAD: workload,
      WORLD_QUEUE_ED25519_PRIVATE_KEY: { get: async () => format === 'typed' ? 'ed25519-pkcs8:' + privateKey : privateKey },
      EVE_RELEASES: { [revision]: 'PINNED_EXECUTOR' },
      PINNED_EXECUTOR: { async fetch(request) {
        const received = await request.text()
        expect(received).toBe(body)
        expect(await authenticateDelivery(publicKey, revision, request.headers, received, workload)).toBe(true)
        delivered++
        return new Response(null, { status: 204, headers: { 'x-mikka-eve-release': revision } })
      } },
    }
    await consumeWorldQueue({ messages: [{
      body: { revision, dueAt: Date.now() - 1000, body }, attempts: 1,
      ack() { acknowledged++ }, retry() { retried++ },
    }] }, env)
    expect({ delivered, acknowledged, retried }).toEqual({ delivered: 1, acknowledged: 1, retried: 0 })
  },
)

test('the private preview marker joins an acknowledged first native Business World delivery to its verified Node handler',async()=>{
  const {vi}=await import('vitest')
  const {createNodeQueue}=await import('../src/node-queue.mjs')
  const {currentNativeDeliveryReceipt}=await import('@mikka/protocol/node-native-delivery-receipt')
  const {bodyDigest}=await import('../src/queue-auth.mjs')
  const log=vi.spyOn(console,'info').mockImplementation(()=>{})
  const revision='abc1234-10-1'
  const pair=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
  const key=Buffer.from(await crypto.subtle.exportKey('pkcs8',pair.privateKey)).toString('base64')
  const verify='ed25519-public:'+Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64')
  let seen,expected,acks=0,retries=0
  vi.stubEnv('MIKKA_DEPLOYMENT_STAGE','preview');vi.stubEnv('MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT','fixture')
  const api=createNodeQueue({deploymentId:revision,verificationKey:verify,workload:'business',fetchBound(){throw Error('Unexpected fetch')}})
  const body=JSON.stringify({messageId:'msg_dedicated',queueName:'__wkf_workflow_session',message:{runId:'fixture-owned'}})
  try {
    const exercise=()=>consumeWorldQueue({messages:[{body:{revision,dueAt:Date.now()-1,body},attempts:1,ack(){acks++},retry(){retries++}}]},{
      WORLD_WORKLOAD:'business',EVE_WORLD_NAMESPACE:'mikka-eve-schedule-fixture',MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT:'fixture',
      WORLD_QUEUE_ED25519_PRIVATE_KEY:key,EVE_RELEASES:{[revision]:'TARGET'},TARGET:{async fetch(request){
        expected=await bodyDigest(request.headers.get('x-mikka-queue-signature'))
        return api.createQueueHandler('__wkf_workflow_',async()=>{seen=currentNativeDeliveryReceipt()})(request)
      }}
    })
    await exercise()
    expect({acks,retries}).toEqual({acks:1,retries:0});expect(seen).toEqual({deliverySha256:expected,retries:0})
    expect(log).toHaveBeenCalledWith({msg:'scheduled_native_queue_ack',deliverySha256:expected,revision,attempts:1});expect(currentNativeDeliveryReceipt()).toBeUndefined()
    log.mockImplementation(()=>{throw Error('sink unavailable')});await exercise();expect({acks,retries}).toEqual({acks:2,retries:0})
  } finally {log.mockRestore();vi.unstubAllEnvs()}
})

test('a failed diagnostic neither duplicates a successful SDK invocation nor swallows the original SDK error',async()=>{
  const {withNativeDeliveryReceipt}=await import('@mikka/protocol/node-native-delivery-receipt')
  let calls=0
  const broken=()=>{throw Error('diagnostic missing')}
  expect(await withNativeDeliveryReceipt(broken,()=>{calls++;return 202})).toBe(202)
  for(const observe of [broken,()=>({retries:0})]){
    await expect(withNativeDeliveryReceipt(observe,()=>{calls++;throw Error('actual business failure')})).rejects.toThrow('actual business failure')
  }
  expect(calls).toBe(3)
})
