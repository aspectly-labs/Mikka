import { z } from 'zod'
import { completedCiSuite } from './ci-suite-event'
import { emitIntegrationEvent, eveEventSubscriptionsEnabled, sourceEvents } from '../eve/integration-events'

const eventName = z.enum(sourceEvents.github)
const eventData = z.object({
  action: z.string(),
  repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  pull_request: z.object({ number: z.number().int().positive() }).optional(),
})

/** The cloud receiver has already authenticated the exact payload and delivery ID. */
export async function emitCloudGitHubEvent(event: string | null, rawBody: string, deliveryId: string) {
  if (!eveEventSubscriptionsEnabled()) return false
  let payload: unknown
  try { payload = JSON.parse(rawBody) } catch {
    // boundary-fallback: external GitHub webhook deliveries may have non-JSON bodies and are ignored as non-matching events
    return false
  }
  const parsed = eventData.safeParse(payload)
  if (!parsed.success) return false
  const name = eventName.safeParse(`github.${event}.${parsed.data.action}`)
  if (!name.success) return false
  const suite = completedCiSuite(event ?? '', payload)
  const repository = parsed.data.repository.full_name.toLowerCase()
  let numbers = parsed.data.pull_request ? [parsed.data.pull_request.number] : suite?.numbers ?? []
  if (!numbers.length && suite) {
    const { pool } = await import('../db')
    const { rows } = await pool.query<{ url: string }>(`SELECT DISTINCT "pullRequest"->>'url' AS url
      FROM run_publications
      WHERE status='published' AND "remoteKey" IN ($1,$2) AND "pullRequest"->>'headSha'=$3
        AND "pullRequest"->>'state' IN ('open','draft')`, [repository, `v2/github.com/${repository}`, suite.headSha])
    const prefix = `https://github.com/${repository}/pull/`
    numbers = rows.flatMap(({ url }) => {
      if (!url?.toLowerCase().startsWith(prefix)) return []
      const number = Number(url.slice(prefix.length))
      return Number.isSafeInteger(number) && number > 0 ? [number] : []
    })
  }
  if (!numbers.length && !suite) return false
  const [owner, repo] = repository.split('/') as [string, string]
  if (suite) await emitIntegrationEvent({ source: 'github', name: name.data, id: deliveryId, input: { owner, repo },
    description: 'A GitHub check suite completed.', githubPayload: subscriptionPayload(payload) })
  for (const number of numbers) {
    await emitIntegrationEvent({ source: 'github', name: name.data, id: deliveryId, input: { owner, repo, number },
      description: JSON.stringify({ repository: `${owner}/${repo}`, number, headSha: suite?.heads[number] ?? suite?.headSha,
        conclusion: suite?.conclusion, instruction: 'Read the current GitHub PR and checks before acting.' }),
      githubPayload: subscriptionPayload(payload) })
  }
  return true
}

function subscriptionPayload(payload: unknown) {
  const row = z.object({ action: z.string(), installation: z.json().optional(), repository: z.json(),
    pull_request: z.json().optional(), check_suite: z.json().optional() }).parse(payload)
  return { action: row.action, repository: row.repository,
    ...(row.installation ? { installation: row.installation } : {}),
    ...(row.pull_request ? { pull_request: row.pull_request } : {}), ...(row.check_suite ? { check_suite: row.check_suite } : {}) }
}
