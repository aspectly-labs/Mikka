import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { supportsWritePlanning } from './write-planning-model'

test('only the dedicated planner can plan writes without an operator allocation', t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_WRITE_PLANNING_MODEL: undefined })
  assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model: 'mikka-planning' }), true)
  for (const model of ['openai/gpt-6-luna', 'fixture/planner', 'mikka-decision', null]) {
    assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model }), false)
  }
  assert.equal(supportsWritePlanning(JSON.parse('{"harness":"ai_sdk"}')), false)
})

test('write planning requires the exact managed model and excludes connected routes', t => {
  const allocated = 'fixture/planner'
  t.mock.property(process, 'env', { ...process.env, MIKKA_WRITE_PLANNING_MODEL: allocated })
  assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model: allocated + '-other' }), false)
  assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model: allocated.toUpperCase() }), false)
  for (const model of ['mikka-planning', allocated]) {
    assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model }), true)
    assert.equal(supportsWritePlanning({ harness: 'codex', model }), false)
    const scope = { modelId: model, ownerId: 'owner', workspaceId: randomUUID(), consumerId: randomUUID() }
    assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model, modelSelection: {
      ...scope, type: 'api_key', keyId: randomUUID(),
    } }), false)
    assert.equal(supportsWritePlanning({ harness: 'ai_sdk', model, modelSelection: {
      ...scope, type: 'subscription', bindingId: randomUUID(), connectionId: randomUUID(), connectionRevision: 1, route: 'codex_cpa',
    } }), false)
  }
})

test('a synthetic prebuilt image message retains its image part in prompt projection',async()=>{
 const { promptMessages }=await import('@/lib/coordinator/context')
 const message={ role:'user' as const, content:[{type:'text' as const,text:'Please use this image'}, {type:'image' as const,image:new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64'))}], mikkaUserEvent:{id:'fixture',sentAt:null} }
 const prompt=promptMessages(null,[{position:1,message}])
 assert.deepEqual(prompt[0].content,message.content)
})

// Exercises the real current text ingress. Image ingestion is separately owned
// by #331; this does not assert that an attachment reaches the model.
test('real text event reaches the prompt without requiring an image',async()=>{
 const { userMessageEvent }=await import('@/lib/coordinator-events')
 const { eventPrompt,promptMessages }=await import('@/lib/coordinator/context')
 const { sourcedEventMessage }=await import('@/lib/coordinator/message-safety')
 const event=userMessageEvent('owner','Cancel the calendar event I identified',{botId:'c0000000-0000-4000-8000-0000000c0de9'})
 const message=sourcedEventMessage({...event,id:'fixture'},eventPrompt(event))
 const prompt=promptMessages(null,[{position:1,message}])
 assert.equal(prompt[0].role,'user')
 assert.equal(prompt[0].content,'Cancel the calendar event I identified')
})
