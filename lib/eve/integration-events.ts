import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { readEnv } from '../env/server'
import { INTERNAL_PRODUCT_ORIGIN } from '../env/hosts'
import { eveEventSubscriptionsEnabled } from './subscription-release'

export { eveEventSubscriptionsEnabled } from './subscription-release'

export const sourceEvents = {
  linear: ['linear.issue_created', 'linear.issue_status_changed', 'linear.issue_label_added', 'linear.issue_assigned', 'linear.comment_created'],
  slack: ['slack.message', 'slack.mention', 'slack.reaction_added'],
  webhook: ['webhook.received'],
  github: ['github.check_suite.completed', 'github.pull_request.synchronize', 'github.pull_request.reopened',
    'github.pull_request.closed', 'github.pull_request_review.submitted', 'github.pull_request_review_comment.created'],
} as const

const scopeId = z.string().min(1).max(100)
export const eventInput = {
  linear: z.object({ organization: scopeId, team: scopeId }).strict(),
  slack: z.object({ app: scopeId, team: scopeId, channel: scopeId }).strict(),
  webhook: z.object({ schedule: z.uuid() }).strict(),
  github: z.object({ owner: scopeId, repo: scopeId, number: z.number().int().positive().optional() }).strict(),
}

export const integrationEvent = z.discriminatedUnion('source', [
  z.object({ source: z.literal('linear'), name: z.enum(sourceEvents.linear), input: eventInput.linear, id: z.string().min(1).max(256), description: z.string().max(16_000) }),
  z.object({ source: z.literal('slack'), name: z.enum(sourceEvents.slack), input: eventInput.slack, id: z.string().min(1).max(256), description: z.string().max(16_000) }),
  z.object({ source: z.literal('github'), name: z.enum(sourceEvents.github), input: eventInput.github, id: z.string().min(1).max(256), description: z.string().max(16_000), githubPayload: z.record(z.string(), z.json()).optional() }),
  z.object({ source: z.literal('webhook'), name: z.enum(sourceEvents.webhook), input: eventInput.webhook, id: z.string().min(1).max(256), description: z.string().max(66_000) }),
])
type IntegrationEvent = z.infer<typeof integrationEvent>

const route = '/eve/v1/mikka/integration-event'
const signature = (secret: string, stamp: string, body: string) => createHmac('sha256', secret)
  .update(`mikka-eve-integration-event-v1:${stamp}:${body}`).digest()

export function verifyIntegrationEvent(body: string, proof: string | null) {
  if (!eveEventSubscriptionsEnabled()) return false
  const secret = readEnv('BETTER_AUTH_SECRET')
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(proof ?? '')
  if (!secret || !match || Math.abs(Date.now() - Number(match[1])) > 60_000) return false
  return timingSafeEqual(signature(secret, match[1], body), Buffer.from(match[2], 'hex'))
}

export async function emitIntegrationEvent(event: IntegrationEvent) {
  if (!eveEventSubscriptionsEnabled()) return
  const secret = readEnv('BETTER_AUTH_SECRET')
  if (!secret) throw new Error('eveIntegrationEventUnavailable')
  const { proxyEveRequest } = await import('../eve-service-proxy')
  const body = JSON.stringify(integrationEvent.parse(event))
  const stamp = String(Date.now())
  const request = new Request(new URL(route, INTERNAL_PRODUCT_ORIGIN), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-mikka-integration-proof': `${stamp}.${signature(secret, stamp, body).toString('hex')}` },
    body,
  })
  const response = await proxyEveRequest(request, route)
  await response.body?.cancel()
  if (!response.ok) throw new Error('eveIntegrationEventUnavailable')
}
