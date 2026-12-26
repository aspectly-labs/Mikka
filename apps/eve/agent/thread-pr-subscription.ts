import type { ChannelEvent, ChannelOnSubscribe } from 'eve/experimental/channels'
import { subscriptionCommand } from '../../../lib/eve/subscription-command'

/** Only ordinary subscriptions return undefined. A denied command must never fall back to ordinary delivery. */
export async function threadPrSubscription({ auth, sessionId, subscription, event }: Parameters<ChannelOnSubscribe>[0] & { event?: ChannelEvent }, githubEvent = true) {
  const command = subscriptionCommand(auth)
  if (!command) return undefined
  if (!githubEvent) return false
  const { authorizedThreadPrSubscription, deliverThreadPrSubscription } = await import('../../../lib/eve/thread-pr-subscriptions')
  const binding = await authorizedThreadPrSubscription(auth, command, sessionId, subscription.input)
  if (binding && event) await deliverThreadPrSubscription(binding, event)
  return Boolean(binding)
}
