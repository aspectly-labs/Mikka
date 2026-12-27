import 'server-only'
import { proxyEveRequest } from '@/lib/eve-service-proxy'
import { eveEventSubscriptionsEnabled } from '@/lib/eve/integration-events'

const subscriptionEvents = new Set(['check_suite', 'pull_request', 'pull_request_review', 'pull_request_review_comment'])

/** Eve verifies the original GitHub signature and deduplicates by delivery ID. */
export function forwardGitHubSubscriptionWebhook(request: Request, rawBody: string) {
  if (!eveEventSubscriptionsEnabled()) return null
  const event = request.headers.get('x-github-event') ?? ''
  const delivery = request.headers.get('x-github-delivery') ?? ''
  if (!subscriptionEvents.has(event) || !/^[A-Za-z0-9-]{1,100}$/.test(delivery)) return null
  const signature = request.headers.get('x-hub-signature-256')
  if (!signature) return null
  return proxyEveRequest(new Request(new URL('/mikka/api/agents/eve/v1/github', request.url), {
    method: 'POST',
    signal: request.signal,
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': delivery,
      'x-hub-signature-256': signature,
    },
    body: rawBody,
  }), '/eve/v1/github')
}
