import { githubChannel } from 'eve/channels/github'
import { describeGitHubEvent } from 'eve/experimental/channels/github'
import { z } from 'zod'
import { subscriptionCommand } from '../../../../lib/eve/subscription-command'
import { canSubscribeGitHub } from '../../../../lib/eve/github-subscription-access'

const githubDelivery = z.object({ payload: z.object({
  repository: z.object({ id: z.number().int().positive() }),
  installation: z.object({ id: z.number().int().positive() }),
}) })

async function appCredential(key: 'id' | 'pem' | 'webhookSecret' | 'slug') {
  const { readGitHubAppConfig } = await import('../../../../lib/github/app-config')
  const value = (await readGitHubAppConfig())[key]
  if (!value) throw new Error('githubNotConnected')
  return value
}

export default githubChannel({
  credentials: {
    appId: () => appCredential('id'),
    privateKey: () => appCredential('pem'),
    webhookSecret: () => appCredential('webhookSecret'),
    appSlug: () => appCredential('slug'),
  },
  onComment: () => null,
  experimental: {
    subscriptions: {
      events: ['check_suite.completed', 'pull_request', 'pull_request_review.submitted', 'pull_request_review_comment.created'],
      async onSubscribe({ auth, sessionId, subscription }) {
        const { authorizedThreadPrSubscription } = await import('../../../../lib/eve/thread-pr-subscriptions')
        const accepted = subscriptionCommand(auth)
          ? await authorizedThreadPrSubscription(auth, sessionId, subscription.input)
          : await canSubscribeGitHub(auth, sessionId, subscription.input)
        if (!accepted) throw new Error('githubRepositoryForbidden')
      },
      async onEvent({ auth, sessionId, event, subscription }) {
        if (subscriptionCommand(auth)) {
          const { authorizedThreadPrSubscription, deliverThreadPrSubscription } = await import('../../../../lib/eve/thread-pr-subscriptions')
          const binding = await authorizedThreadPrSubscription(auth, sessionId, subscription.input)
          if (binding) await deliverThreadPrSubscription(binding, event)
          return null
        }
        const delivery = githubDelivery.safeParse(event.data)
        if (!delivery.success) return null
        const { repository, installation } = delivery.data.payload
        return await canSubscribeGitHub(auth, sessionId, subscription.input, {
          repositoryId: repository.id, installationId: installation.id,
        }) ? describeGitHubEvent(event) : null
      },
    },
  },
})
