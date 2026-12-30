import { subscriptionFixture } from '@mikka/protocol/test-fixtures/subscription'
import type { SubscriptionRoute } from '@mikka/protocol/subscription'
import { SubscriptionRepository, type ConnectionRow } from '../../lib/subscription-repository'
import type { SubscriptionChatTransport } from '../../lib/subscription-service'

export function fixtureSubscriptionAccount(route: SubscriptionRoute = 'claude_cpa') {
  const { use, access } = subscriptionFixture(route)
  const binding = { ...access.binding!, modelId: 'fixture-model' }
  const { id, ownerId, workspaceId, provider, state, revision, quota } = access.connection!
  quota.observedAt = new Date().toISOString()
  const row: ConnectionRow & { quota: typeof quota } = { id, ownerId, workspaceId, provider: provider === 'openai' ? 'codex' : 'claude', state, epoch: String(revision), quota }
  const repository = new SubscriptionRepository({ query() { throw new Error('unexpected database request') } })
  repository.connection = async () => structuredClone(row)
  repository.bindingConnection = async (_owner, _id, includeCatalog) => {
    const connection = structuredClone(row)
    if (!includeCatalog) delete connection.modelCatalog
    return { binding: { ...binding }, connection }
  }
  return { use, binding, row, repository }
}

/** Tests of SDK serialization and callers isolate inference at the transport. */
export function fixtureSubscriptionChat<Payload>(worker: { stream(revision: number, model: string, payload: Payload, signal?: AbortSignal): ReadableStream<Uint8Array> }): SubscriptionChatTransport {
  return async (_use, model, payload, signal) => new Response(worker.stream(1, model, JSON.parse(payload), signal), {
    headers: { 'content-type': 'text/event-stream' },
  })
}
