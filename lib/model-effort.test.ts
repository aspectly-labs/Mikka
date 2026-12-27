// A Bot's saved reasoning effort reaches every chat model call (lib/model-effort.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import { withModelOptions } from './model-effort'
import { extractProviderSpeedModes, resolveSpeedModesFromEvidence } from './model-routing'

type Model = Parameters<typeof withModelOptions>[0]
type Request = Parameters<Model['doStream']>[0]
function recorder(modelId: string) {
  const calls: Request[] = []
  const model = {
    specificationVersion: 'v4', provider: 'test', modelId, supportedUrls: {},
    doStream: async (options: Request) => { calls.push(options); return { stream: new ReadableStream() } },
    doGenerate: async (options: Request) => { calls.push(options); return {} },
  } as unknown as Model
  return { model, calls }
}

test('a supported effort is added to each call; the call\'s own options win', async () => {
  const { model, calls } = recorder('claude-haiku-5-5')
  const wrapped = withModelOptions(model, { effort: 'high' })
  await wrapped.doStream({ prompt: [], providerOptions: { anthropic: { effort: 'low', cacheControl: true } } })
  await wrapped.doGenerate({ prompt: [] })
  assert.deepEqual(calls[0].providerOptions, { openai: { reasoningEffort: 'high' }, openaiCompatible: { reasoningEffort: 'high' }, anthropic: { effort: 'low', cacheControl: true } })
  assert.deepEqual(calls[1].providerOptions?.anthropic, { effort: 'high' })
  const codex = recorder('openai/gpt-6-luna')
  await withModelOptions(codex.model, { effort: 'xhigh' }).doStream({ prompt: [] })
  assert.deepEqual(codex.calls[0].providerOptions?.openai, { reasoningEffort: 'xhigh' })
})

test('stream and generate preserve the provider-approved effort for the turn', async () => {
  const { model, calls } = recorder('gpt-5.5')
  assert.equal(withModelOptions(model, { effort: null }), model)
  assert.equal(withModelOptions(model, { effort: undefined }), model)
  const wrapped = withModelOptions(model, { effort: 'max' })
  await wrapped.doGenerate({ prompt: [] })
  await wrapped.doStream({ prompt: [] })
  assert.deepEqual(calls.map(call => call.providerOptions?.openai?.reasoningEffort), ['max', 'max'])
})

test('speed capabilities come strictly from server evidence and withModelOptions maps fast/ultrafast', async () => {
  assert.deepEqual(extractProviderSpeedModes({ service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] }), ['fast', 'ultrafast'])
  assert.deepEqual(extractProviderSpeedModes({ service_tiers: [{ id: 'priority' }] }), ['fast'])
  assert.deepEqual(extractProviderSpeedModes({ service_tiers: [] }), [])
  assert.deepEqual(extractProviderSpeedModes({ supports_fast_mode: true }), ['fast'])
  assert.deepEqual(extractProviderSpeedModes({ tags: ['fast', 'reasoning'] }), ['fast'])
  assert.equal(extractProviderSpeedModes({ id: 'gpt-6-astra' }), undefined)
  assert.deepEqual(resolveSpeedModesFromEvidence({}), [])
  assert.deepEqual(resolveSpeedModesFromEvidence({ prioritySupported: true, ultrafastSupported: false }), ['fast'])
  assert.deepEqual(resolveSpeedModesFromEvidence({ prioritySupported: true, ultrafastSupported: true }), ['fast', 'ultrafast'])
  assert.deepEqual(resolveSpeedModesFromEvidence({ advertised: [] }), [])

  const { model, calls } = recorder('openai/gpt-6-astra')
  await withModelOptions(model, { serviceTier: 'ultrafast' }).doStream({ prompt: [] })
  assert.deepEqual(calls[0].providerOptions, { openai: { serviceTier: 'ultrafast' }, openaiCompatible: { service_tier: 'ultrafast' } })
  const fastRec = recorder('anthropic/claude-opus-5.5')
  await withModelOptions(fastRec.model, { serviceTier: 'fast' }).doStream({ prompt: [] })
  assert.deepEqual(fastRec.calls[0].providerOptions, { openai: { serviceTier: 'priority' }, openaiCompatible: { service_tier: 'priority' }, anthropic: { speed: 'fast' } })
})

test('combined model options preserve caller overrides and append the Claude beta only once', async () => {
  const { model, calls } = recorder('anthropic/claude-haiku-5-5')
  const wrapped = withModelOptions(model, { effort: 'high', serviceTier: 'fast' })
  const beta = 'feature,fast-mode-2026-02-01'
  await wrapped.doStream({ prompt: [], headers: { 'anthropic-beta': 'feature' }, providerOptions: { anthropic: { effort: 'low' } } })
  await wrapped.doGenerate({ prompt: [], headers: { 'anthropic-beta': beta } })
  assert.deepEqual(calls.map(call => call.headers), [{ 'anthropic-beta': beta }, { 'anthropic-beta': beta }])
  assert.deepEqual(calls.map(call => call.providerOptions?.anthropic), [{ effort: 'low', speed: 'fast' }, { effort: 'high', speed: 'fast' }])
})
