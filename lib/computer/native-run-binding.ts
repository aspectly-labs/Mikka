import 'server-only'
import type { Pool } from 'pg'
import { SubscriptionRepository } from '@/lib/subscription-repository'
import { nativeRouteForHarness } from '@/lib/subscriptions/registry-contract'
/** Scheduling reads only metadata. Actual native credentials still require the
 * existing subscriptionRuntime custody/authentication path at execution time. */
export async function nativeRunBinding(pool: Pick<Pool, 'query'>, userId: string, agentId: string, harness: string, workspaceId?: string, bindingId?: string) {
  const expectedRoute = nativeRouteForHarness(harness)
  if (!expectedRoute) return null
  const repository = new SubscriptionRepository(pool)
  const binding = await repository.nativeBinding(userId, agentId, harness as 'codex' | 'claude_code', bindingId, workspaceId, { currentConnection: true })
  if (!binding || binding.consumerId !== agentId || binding.route !== expectedRoute || (workspaceId && binding.workspaceId !== workspaceId)) return null
  return binding
}
