import 'server-only'
import { runtimeEnv } from '@/lib/env/server'
import type { FlagKey } from '@/lib/feature-flags'
import { isChatSubscriptionRoute, isNativeSubscriptionRoute } from './subscriptions/registry-contract'

/**
 * Which subscription routes run for a subscription's owner, decided per person
 * in PostHog (Alex, 2026-11-02: feature switches are PostHog flags):
 * mikka-byos-subscription-chat lets the owner's subscription answer bot chats
 * (claude_cpa, codex_cpa); mikka-byos-subscription-native lets it run threads
 * on a computer (claude_code_cli, codex_cli). The model menu, the bot's model
 * resolver and the subscription runtime all read this one check, so a route
 * that is off is neither offered nor run. Without a PostHog project, both
 * shipped routes default on. A configured PostHog failure retains its closed behavior. MIKKA_BYOS_VALIDATED_MODEL_ROUTES
 * and MIKKA_BYOS_VALIDATED_NATIVE_ROUTES still turn a route on for every owner,
 * for test environments; production does not set them.
 */
export const SUBSCRIPTION_ROUTE_FLAGS = { chat: 'mikka-byos-subscription-chat', native: 'mikka-byos-subscription-native' } as const

export async function subscriptionRouteReady(
  route: string,
  ownerId: string,
  env: Record<string, string | undefined> = runtimeEnv(),
  flag: (key: FlagKey, userId: string) => Promise<boolean> = async (key, userId) => (await import('./posthog-server')).serverFlagEnabled(key, userId),
): Promise<boolean> {
  const chat = isChatSubscriptionRoute(route)
  if (!chat && !isNativeSubscriptionRoute(route)) return false
  const listed = (env[chat ? 'MIKKA_BYOS_VALIDATED_MODEL_ROUTES' : 'MIKKA_BYOS_VALIDATED_NATIVE_ROUTES'] ?? '').split(',')
  if (listed.includes(route)) return true
  return flag(chat ? SUBSCRIPTION_ROUTE_FLAGS.chat : SUBSCRIPTION_ROUTE_FLAGS.native, ownerId)
}
