import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import type { GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import type { AuthResult } from 'eve/channels/auth'
import type { ChannelOnSubscribe } from 'eve/experimental/channels'
import { db, pool } from '../db'
import { agentRuns, agents, issues, runPublications } from '../db/schema'
import { eveEventSubscriptionsEnabled } from './integration-events'
import { assertEveScope, scopeAuth, scopeFromAuth, type EveScope } from './scope'
import { subscriptionCommand, subscriptionCommandSchema, type SubscriptionCommand } from './subscription-command'
import { internalEveHeaders } from './auth'
import { INTERNAL_PRODUCT_ORIGIN } from '../env/hosts'
import { readRunChain } from '../threads/read'
import { githubGet, githubRepositoryReadCredential, GitHubAccessError } from '../github/user-access'
import { githubRepository } from '../github/run-pull-request'
import { completedCiSuite } from '../github/ci-suite-event'
import { readReviewChecks, reviewCheckCounts } from '../github/review-checks'
import { queueGitHubThreadEvent } from '../thread-delivery-queue'

const eventNames = ['check_suite.completed', 'pull_request.closed', 'pull_request.synchronize',
  'pull_request.reopened', 'pull_request_review.submitted', 'pull_request_review_comment.created'] as const
const pullUrlPattern = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/i
const sha = z.string().regex(/^[a-f0-9]{40}$/i).transform(value => value.toLowerCase())
export const watchPullRequestInput = z.object({ url: z.string().max(400).regex(pullUrlPattern), headSha: sha }).strict()
const identity = z.object({ id: z.number().int().positive() })
const githubPull = z.object({
  number: z.number().int().positive(), html_url: z.string(), state: z.enum(['open', 'closed']),
  merged_at: z.string().nullable(), draft: z.boolean(), body: z.string().nullable(),
  mergeable: z.boolean().nullable().optional(),
  head: z.object({ ref: z.string(), sha, repo: identity.nullable() }),
  base: z.object({ repo: identity }),
})
const receipt = z.object({ sessionId: z.string(), receipts: z.array(z.object({ id: z.string(), status: z.literal('active') })) })
type WorkerRun = { id: string; userId: string; workspaceId?: string; botId: string | null; issueId: string | null }
type Binding = {
  root_run_id: string; owner_id: string; workspace_id: string; bot_id: string; issue_id: string
  remote_key: string; repository_id: string; installation_id: string; pull_number: number; pull_url: string
  branch: string; head_sha: string; source: 'github' | 'integration-events'; generation: string
  session_id: string | null; subscriptions: string[] | null; stopped_at: Date | null
}
type Event = { name: string; id: string; data: unknown }
const scopeFor = (binding: Binding): EveScope =>
  ({ ownerId: binding.owner_id, botId: binding.bot_id, workspaceId: binding.workspace_id, surface: 'web' })

function registerCalls(binding: Binding): SubscriptionCommand['calls'] {
  const { owner, repo } = githubRepository(binding.remote_key)
  return eventNames.map(event => ({
    name: 'eve__subscribe',
    input: {
      source: binding.source, event: binding.source === 'github' ? event : `github.${event}`, ttlMs: null,
      input: { owner, repo, ...(event === 'check_suite.completed' ? {} : { number: binding.pull_number }) },
    },
  }))
}

type BindingKey = Pick<SubscriptionCommand, 'rootRunId' | 'generation'>

async function healthyBinding(scope: EveScope, command: BindingKey) {
  await assertEveScope(scope)
  const { rows: [row] } = await db.execute<Binding>(sql`SELECT b.* FROM eve_thread_pr_bindings b
    JOIN ${agentRuns} r ON r.id=b.root_run_id AND r."userId"=b.owner_id AND r."workspaceId"=b.workspace_id
    JOIN ${issues} i ON i.id=b.issue_id AND i."workspaceId"=b.workspace_id AND i."ownershipState"='bound'
    WHERE b.root_run_id=${command.rootRunId} AND b.generation=${command.generation}
      AND b.owner_id=${scope.ownerId} AND b.bot_id=${scope.botId} AND b.workspace_id=${scope.workspaceId}
      AND b.stopped_at IS NULL AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r."stopRequestedAt" IS NULL`)
  return row ?? null
}

export async function assertSubscriptionCommand(scope: EveScope, command: SubscriptionCommand) {
  if (!eveEventSubscriptionsEnabled()) throw new Error('eveEventSubscriptionsDisabled')
  const row = await healthyBinding(scope, command)
  if (!row) throw new Error('eveThreadSubscriptionForbidden')
  const expected = subscriptionCommandSchema.parse({ ...command, calls: registerCalls(row) }).calls
  if (JSON.stringify(expected) !== JSON.stringify(command.calls)) throw new Error('eveThreadSubscriptionForbidden')
  if (row.subscriptions && row.session_id) return { sessionId: row.session_id,
    receipts: row.subscriptions.map(id => ({ id, status: 'active' as const })) }
  return null
}

export async function rememberSubscriptionReceipt(command: BindingKey, sessionId: string, ids: string[]) {
  const result = await pool.query(`UPDATE eve_thread_pr_bindings SET subscriptions=$4::jsonb
    WHERE root_run_id=$1 AND generation=$2 AND session_id=$3 AND stopped_at IS NULL`,
  [command.rootRunId, command.generation, sessionId, JSON.stringify(ids)])
  if (!result.rowCount) throw new Error('eveThreadSubscriptionUnavailable')
}

export async function endSubscriptionSession(scope: EveScope, command: BindingKey) {
  await assertEveScope(scope)
  const { rows: [binding] } = await pool.query<Binding>(`SELECT * FROM eve_thread_pr_bindings
    WHERE root_run_id=$1 AND generation=$2 AND owner_id=$3 AND bot_id=$4 AND workspace_id=$5 AND stopped_at IS NOT NULL`,
  [command.rootRunId, command.generation, scope.ownerId, scope.botId, scope.workspaceId])
  if (!binding?.session_id) return
  const { sessions } = await import('eve/server')
  try { await sessions.end(binding.session_id, { auth: scopeAuth(scope), reason: 'PR subscription stopped' }) }
  catch (error) { if (!(error instanceof Error) || error.name !== 'SessionNotActiveError') throw error }
  await pool.query('UPDATE eve_thread_pr_bindings SET subscriptions=NULL WHERE root_run_id=$1 AND generation=$2 AND stopped_at IS NOT NULL',
    [binding.root_run_id, binding.generation])
}

export async function bindSubscriptionSession(auth: AuthResult | null, sessionId: string) {
  const command = subscriptionCommand(auth)
  if (!command) return
  const scope = scopeFromAuth(auth)
  const result = await pool.query(`UPDATE eve_thread_pr_bindings SET session_id=$1
    WHERE root_run_id=$2 AND generation=$3 AND owner_id=$4 AND workspace_id=$5 AND bot_id=$6
      AND stopped_at IS NULL AND (session_id IS NULL OR session_id=$1)`,
  [sessionId, command.rootRunId, command.generation, scope.ownerId, scope.workspaceId, scope.botId])
  if (!result.rowCount) throw new Error('eveThreadSubscriptionForbidden')
}

async function callEve(binding: Binding, action: 'subscribe' | 'stop', signal?: AbortSignal) {
  const { proxyEveRequest } = await import('../eve-service-proxy')
  const path = `/eve/v1/mikka/thread-subscriptions${action === 'stop' ? '/stop' : ''}`
  const body = { rootRunId: binding.root_run_id, generation: binding.generation,
    ...(action === 'subscribe' ? { commandId: randomUUID(), calls: registerCalls(binding) } : {}) }
  const response = await proxyEveRequest(new Request(new URL(path, INTERNAL_PRODUCT_ORIGIN), { method: 'POST', signal,
    headers: { ...internalEveHeaders(scopeFor(binding)), 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), path)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('eveThreadSubscriptionUnavailable')
  }
  if (action === 'subscribe') receipt.parse(await response.json())
}

function authorizedPull(pull: z.infer<typeof githubPull>, binding: Pick<Binding, 'repository_id' | 'branch' | 'issue_id' | 'pull_number' | 'pull_url'>) {
  return pull.number === binding.pull_number && pull.html_url.toLowerCase() === binding.pull_url.toLowerCase() &&
    pull.head.ref === binding.branch && String(pull.head.repo?.id) === binding.repository_id &&
    String(pull.base.repo.id) === binding.repository_id && Boolean(pull.body?.trimEnd().endsWith(`<!-- mikka-issue:${binding.issue_id} -->`))
}

export async function watchThreadPullRequest(run: WorkerRun, input: z.infer<typeof watchPullRequestInput>, signal?: AbortSignal) {
  if (!eveEventSubscriptionsEnabled()) return { status: 'unavailable' as const }
  const match = pullUrlPattern.exec(input.url)
  if (!match || !run.botId || !run.issueId || !run.workspaceId) throw new Error('eveThreadSubscriptionForbidden')
  const owner = match[1]!, repo = match[2]!, number = match[3]!
  const remote = `v2/github.com/${owner.toLowerCase()}/${repo.toLowerCase()}`
  const chain = await readRunChain(pool, run.userId, run.id)
  if (!chain || chain.latestRunId !== run.id) throw new Error('eveThreadSubscriptionForbidden')
  const { rows: [assignment] } = await db.execute<{ branch: string }>(sql`SELECT p.branch FROM ${runPublications} p
    JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
    JOIN ${agents} a ON a.id=r."agentId"
    WHERE r.id=${run.id} AND r."userId"=${run.userId} AND r."workspaceId"=${run.workspaceId} AND r."botId"=${run.botId} AND r."issueId"=${run.issueId}
      AND p."remoteKey"=${remote} AND p.branch IS NOT NULL AND r.kind IN ('implement','fix') AND r."stopRequestedAt" IS NULL
      AND coalesce(r."agentDefinition"->>'harness',a.harness) IN ('claude_code','codex')
      AND r."agentDefinition"->'codexGoal' IS NULL
      AND r."agentDefinition"->>'readOnly' IS DISTINCT FROM 'true'`)
  if (!assignment) throw new Error('eveThreadSubscriptionForbidden')
  const budget = { deadline: Date.now() + 20_000, signal }
  const credential = await githubRepositoryReadCredential(run.userId, remote, budget)
  const { path } = githubRepository(remote)
  const pull = githubPull.parse((await githubGet(credential.token, `${path}/pulls/${number}`, budget)).data)
  const candidate = { repository_id: credential.repository.id, branch: assignment.branch, issue_id: run.issueId,
    pull_number: Number(number), pull_url: input.url }
  if (!authorizedPull(pull, candidate) || pull.state !== 'open' || pull.head.sha !== input.headSha) {
    throw new Error('eveThreadPullRequestMismatch')
  }
  const source = credential.kind === 'installation' ? 'integration-events' : 'github'
  const { rows: [binding] } = await pool.query<Binding>(`INSERT INTO eve_thread_pr_bindings
    (root_run_id,owner_id,workspace_id,bot_id,issue_id,remote_key,repository_id,installation_id,pull_number,pull_url,branch,head_sha,generation,source)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT(root_run_id) DO UPDATE SET head_sha=excluded.head_sha,
      generation=CASE WHEN eve_thread_pr_bindings.stopped_at IS NULL THEN eve_thread_pr_bindings.generation ELSE excluded.generation END,
      session_id=CASE WHEN eve_thread_pr_bindings.stopped_at IS NULL THEN eve_thread_pr_bindings.session_id END,
      subscriptions=CASE WHEN eve_thread_pr_bindings.stopped_at IS NULL THEN eve_thread_pr_bindings.subscriptions END,
      stopped_at=NULL
    WHERE eve_thread_pr_bindings.owner_id=excluded.owner_id AND eve_thread_pr_bindings.workspace_id=excluded.workspace_id
      AND eve_thread_pr_bindings.bot_id=excluded.bot_id AND eve_thread_pr_bindings.repository_id=excluded.repository_id
      AND eve_thread_pr_bindings.installation_id=excluded.installation_id AND eve_thread_pr_bindings.pull_number=excluded.pull_number
    RETURNING *`, [chain.rootRunId, run.userId, run.workspaceId, run.botId, run.issueId, remote,
    credential.repository.id, credential.repository.installationId, number, pull.html_url, assignment.branch, input.headSha, randomUUID(), source])
  if (!binding) throw new Error('eveThreadPullRequestMismatch')
  if (!binding.subscriptions) await callEve(binding, 'subscribe', signal)
  // The first provider delivery may predate the subscription. Read GitHub
  // after registration, so a result will either be here or be queued for us.
  const readback = { deadline: Date.now() + 15_000, signal }
  const checks = await readReviewChecks(async requestPath => (await githubGet(credential.token, requestPath, readback)).data, path, input.headSha)
  return { status: 'active' as const, subscription: binding.generation, url: pull.html_url, headSha: input.headSha,
    checks: reviewCheckCounts(checks, input.headSha).counts }
}

export async function stopThreadPullRequest(run: WorkerRun) {
  const chain = await readRunChain(pool, run.userId, run.id)
  if (!chain) throw new Error('eveThreadSubscriptionForbidden')
  const { rows: [binding] } = await pool.query<Binding>(`UPDATE eve_thread_pr_bindings SET stopped_at=coalesce(stopped_at,now())
    WHERE root_run_id=$1 AND owner_id=$2 AND workspace_id=$3 AND bot_id=$4 RETURNING *`,
  [chain.rootRunId, run.userId, run.workspaceId, run.botId])
  if (binding) await pool.query(`UPDATE thread_queued_messages SET status='cancelled'
    WHERE "rootRunId"=$1 AND "userId"=$2 AND "systemEvent" IS NOT NULL AND status='queued'`, [binding.root_run_id, run.userId])
  if (binding?.session_id) await callEve(binding, 'stop', AbortSignal.timeout(20_000))
  return { status: 'stopped' as const }
}

/** Only an ordinary subscription may fall through to the channel's other authorization checks. */
export async function authorizedThreadPrSubscription({ auth, sessionId, subscription, event }: Parameters<ChannelOnSubscribe>[0] & { event?: Event }, githubEvent = true) {
  const command = subscriptionCommand(auth)
  if (!command) return undefined
  if (!githubEvent) return false
  let binding: Binding | null
  try {
    binding = await healthyBinding(scopeFromAuth(auth), command)
  } catch (error) {
    if (error instanceof Error && (error.message === 'botNotFound' || ('code' in error && error.code === 'workspaceAccessDenied'))) return false
    throw error
  }
  if (!binding || binding.session_id !== sessionId || binding.stopped_at) return false
  const scope = z.object({ owner: z.string(), repo: z.string(), number: z.number().optional() }).safeParse(subscription.input)
  const { owner, repo } = githubRepository(binding.remote_key)
  if (!scope.success || scope.data.owner !== owner || scope.data.repo !== repo ||
    (scope.data.number !== undefined && scope.data.number !== binding.pull_number)) return false
  if (event) await deliverThreadPrSubscription(binding, event)
  return true
}

async function deliverThreadPrSubscription(binding: Binding, event: Event) {
  const name = event.name.replace(/^github\./, '')
  const payload = z.object({ payload: z.record(z.string(), z.unknown()) }).safeParse(event.data)
  if (!payload.success) return
  const raw = payload.data.payload
  const source = z.object({ repository: identity, installation: identity }).safeParse(raw)
  if (!source.success || String(source.data.repository.id) !== binding.repository_id ||
    String(source.data.installation.id) !== binding.installation_id) return
  const suite = name === 'check_suite.completed' ? completedCiSuite('check_suite', raw) : null
  if (name === 'check_suite.completed' && (!suite || (suite.numbers.length && !suite.numbers.includes(binding.pull_number)))) return
  const related = z.object({ number: z.number(), head: z.object({ sha }).optional() }).safeParse(raw.pull_request)
  if (!suite && (!related.success || related.data.number !== binding.pull_number)) return
  const budget = { deadline: Date.now() + 18_000 }
  const { path } = githubRepository(binding.remote_key)
  let credential: Awaited<ReturnType<typeof githubRepositoryReadCredential>>
  try { credential = await githubRepositoryReadCredential(binding.owner_id, binding.remote_key, budget) }
  catch (error) { if (error instanceof GitHubAccessError && error.status < 500) return; throw error }
  if (credential.repository.id !== binding.repository_id || credential.repository.installationId !== binding.installation_id) return
  const pull = githubPull.parse((await githubGet(credential.token, `${path}/pulls/${binding.pull_number}`, budget)).data)
  if (!authorizedPull(pull, binding)) return
  const receivedHead = suite?.heads[binding.pull_number] ?? suite?.headSha ?? (related.success ? related.data.head?.sha : undefined)
  if (receivedHead && pull.head.sha !== receivedHead) return
  let kind: Parameters<typeof queueGitHubThreadEvent>[3]['event']
  if (name === 'pull_request.closed' && pull.state === 'closed') kind = pull.merged_at ? 'merged' : 'closed'
  else if (pull.state !== 'open') return
  else if (suite) kind = ['failure', 'timed_out', 'action_required'].includes(suite.conclusion) ? 'ci_failed' : 'ci_completed'
  else if (name.startsWith('pull_request_review')) kind = 'review'
  else if (pull.mergeable === false) kind = 'conflict'
  else return
  const occurrenceId = suite ? `check_suite:${suite.suiteId}:${suite.headSha}:${suite.conclusion}` : event.id
  await pool.query(`UPDATE eve_thread_pr_bindings SET head_sha=$3
    WHERE root_run_id=$1 AND generation=$2 AND stopped_at IS NULL`, [binding.root_run_id, binding.generation, pull.head.sha])
  await queueGitHubThreadEvent(pool, binding.owner_id, binding.root_run_id, {
    kind: 'github_event', id: occurrenceId, pullNumber: binding.pull_number, pullUrl: binding.pull_url,
    headSha: pull.head.sha, event: kind, occurredAt: new Date().toISOString(),
  })
  if ((kind === 'merged' || kind === 'closed') && binding.session_id) {
    await pool.query('UPDATE eve_thread_pr_bindings SET stopped_at=coalesce(stopped_at,now()) WHERE root_run_id=$1 AND generation=$2',
      [binding.root_run_id, binding.generation])
    await endSubscriptionSession(scopeFor(binding), { rootRunId: binding.root_run_id, generation: binding.generation })
  }
}

export async function canDeliverQueuedGitHubEvent(userId: string, rootRunId: string, event: GitHubThreadEvent) {
  if (!eveEventSubscriptionsEnabled()) return false
  const { rows: [binding] } = await pool.query<Binding>(`SELECT * FROM eve_thread_pr_bindings
    WHERE root_run_id=$1 AND owner_id=$2 AND pull_url=$3 AND head_sha=$4
      AND (stopped_at IS NULL OR $5::boolean)`,
  [rootRunId, userId, event.pullUrl, event.headSha, event.event === 'closed' || event.event === 'merged'])
  if (!binding) return false
  const budget = { deadline: Date.now() + 15_000 }
  try {
    const access = await githubRepositoryReadCredential(userId, binding.remote_key, budget)
    if (access.repository.id !== binding.repository_id || access.repository.installationId !== binding.installation_id) return false
    const { path } = githubRepository(binding.remote_key)
    const pull = githubPull.parse((await githubGet(access.token, `${path}/pulls/${binding.pull_number}`, budget)).data)
    return authorizedPull(pull, binding) && pull.head.sha === event.headSha
      && (event.event === 'closed' || event.event === 'merged' ? pull.state === 'closed' : pull.state === 'open')
  } catch (error) {
    if (error instanceof GitHubAccessError && error.status < 500) return false
    throw error
  }
}
