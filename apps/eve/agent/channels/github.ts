import { githubChannel } from 'eve/channels/github'
import { describeGitHubEvent } from 'eve/experimental/channels/github'
import { canSubscribeGitHub } from '../../../../lib/eve/github-subscription-access'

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
        if (!await canSubscribeGitHub(auth, sessionId, subscription.input)) throw new Error('githubRepositoryForbidden')
      },
      async onEvent({ auth, sessionId, event, subscription }) {
        return await canSubscribeGitHub(auth, sessionId, subscription.input) ? describeGitHubEvent(event) : null
      },
    },
  },
})
