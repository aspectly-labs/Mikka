import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { mergePullRequest, pullMergeDependencies } from '@/lib/github/pull-merge'
import { threadChanged } from '@/lib/live/panels'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { threadPullMergeInput, type ThreadPullMergeInput, type PullMergeResult } from '@/lib/pull-directory'

/** A pull request a thread published (run_publications.pullRequest receipt),
 * plus whether the owner armed a "merge when ready" intent on it. */
export type ThreadPullRef = {
  runId: string
  issueId: string
  repo: string
  number: number
  url: string
  title: string | null
  state: 'open' | 'draft' | 'merged' | 'closed'
  headSha: string | null
  autoMerge: boolean
  mergeIntentState: 'armed' | 'cancelled' | 'merged' | 'failed' | null
}

export type ThreadPullMergeResult = {
  repo: string
  number: number
  outcome: 'merged' | 'armed' | 'refused' | 'failed'
  code: string | null
}

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/

/** Refusals that end an armed intent for good: the pull itself moved or the
 * person's grant is gone. Mergeability and pending-check codes keep the
 * intent armed — that is what "when ready" means. */
const TERMINAL_REFUSALS = new Set([
  'githubMergeClosed',
  'githubMergeHeadMoved',
  'githubMergeAuthorizationRequired',
])

function repoNumber(url: string): { repo: string; number: number } | null {
  const m = PULL_URL.exec(url)
  return m ? { repo: m[1]!, number: Number(m[2]) } : null
}

/** Pull requests published by any run of a thread's chain, newest chain run
 * first, with the armed merge intent joined on (runId, repo, number). */
export async function listThreadPulls(database: Pick<Pool, 'query'>, ownerId: string, runIds: readonly string[]): Promise<ThreadPullRef[]> {
  if (!runIds.length) return []
  const { rows } = await database.query<{
    runId: string; issueId: string; pullRequest: { url?: unknown; title?: unknown; state?: unknown; headSha?: unknown } | null
    intentState: string | null
  }>(
    `SELECT p."runId",p."issueId",p."pullRequest",i.state AS "intentState"
     FROM run_publications p
     LEFT JOIN thread_pull_merge_intents i ON i."runId"=p."runId" AND i.repo=(regexp_match(p."pullRequest"->>'url','^https://github\\.com/([^/]+/[^/]+)/pull/[0-9]+'))[1]
       AND i.number=(regexp_match(p."pullRequest"->>'url','/pull/([0-9]+)'))[1]::integer AND i."ownerId"=$2
     WHERE p."runId"=ANY($1::uuid[]) AND p."userId"=$2 AND p."pullRequest"->>'url' IS NOT NULL
     ORDER BY p."updatedAt" DESC`,
    [[...runIds], ownerId])
  const pulls: ThreadPullRef[] = []
  for (const row of rows) {
    const url = typeof row.pullRequest?.url === 'string' ? row.pullRequest.url : null
    const key = url ? repoNumber(url) : null
    if (!url || !key) continue
    const raw = row.pullRequest?.state
    pulls.push({
      runId: row.runId, issueId: row.issueId, repo: key.repo, number: key.number, url,
      title: typeof row.pullRequest?.title === 'string' ? row.pullRequest.title : null,
      state: raw === 'merged' || raw === 'closed' || raw === 'draft' ? raw : 'open',
      headSha: typeof row.pullRequest?.headSha === 'string' ? row.pullRequest.headSha : null,
      autoMerge: row.intentState === 'armed',
      mergeIntentState: (row.intentState as ThreadPullRef['mergeIntentState']) ?? null,
    })
  }
  return pulls
}

const activeTask = `task."ownershipState"='bound'
  AND coalesce(nullif(task.content->'attrs'->'mikka','null'::jsonb),task.content->'attrs'->'orvilo')->>'deletedAt' IS NULL`

/** Arm or clear the intent for one pull the thread published. The pull must
 * be a publication receipt of this chain — an intent can never be planted on
 * a pull the thread did not produce. */
export async function setThreadPullMergeIntent(database: Pick<Pool, 'query'>,
  ownerId: string, workspaceId: string | null, taskId: string | null, runId: string,
  input: ThreadPullMergeInput,
  chain: readonly string[] = [runId]): Promise<ThreadPullRef['mergeIntentState']> {
  if (!threadPullMergeInput.safeParse(input).success) return null
  const { rows: [pub] } = await database.query(
    `SELECT 1 FROM run_publications WHERE "runId"=$1 AND "userId"=$2
       AND "pullRequest"->>'url'=$3`, [runId, ownerId, `https://github.com/${input.repo}/pull/${input.number}`])
  if (!pub) return null
  if (input.enabled) {
    const saved = await database.query(
      `WITH eligible AS (
         SELECT task.id FROM issues task JOIN run_publications p ON p."issueId"=task.id
         WHERE task.id=$4 AND task."workspaceId"=$3 AND ${activeTask}
           AND p."runId"=$5 AND p."userId"=$2 AND p.status='published'
           AND p."pullRequest"->>'url'='https://github.com/'||$6::text||'/pull/'||$7::integer
         FOR SHARE OF task
       ), superseded AS (
         UPDATE thread_pull_merge_intents SET state='cancelled',"updatedAt"=now()
         WHERE "ownerId"=$2 AND "runId"=ANY($10::uuid[]) AND "runId"<>$5 AND repo=$6 AND number=$7 AND state='armed'
           AND EXISTS (SELECT 1 FROM eligible)
       )
       INSERT INTO thread_pull_merge_intents (id,"ownerId","workspaceId","taskId","runId",repo,number,"headSha","confirmFailedChecks",state,"failCode","mergeCommitSha")
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,'armed',NULL,NULL FROM eligible
       ON CONFLICT ("runId",repo,number) DO UPDATE SET "headSha"=$8,"confirmFailedChecks"=$9,state='armed',"failCode"=NULL,"mergeCommitSha"=NULL,
         "workspaceId"=$3,"taskId"=$4,"updatedAt"=now()`,
      [randomUUID(), ownerId, workspaceId ?? '00000000-0000-0000-0000-000000000000', taskId, runId, input.repo, input.number, input.headSha, !!input.confirmFailedChecks, chain])
    if (!saved.rowCount) return null
    await threadChanged(database, runId)
    return 'armed'
  }
  const cancelled = await database.query<{ runId: string }>(
    `UPDATE thread_pull_merge_intents SET state='cancelled',"updatedAt"=now()
      WHERE "runId"=ANY($1::uuid[]) AND "ownerId"=$2 AND repo=$3 AND number=$4 AND state='armed'
      RETURNING "runId"`,
    [chain, ownerId, input.repo, input.number])
  if (!cancelled.rowCount) return null
  for (const row of cancelled.rows) await threadChanged(database, row.runId)
  return 'cancelled'
}

type Intent = {
  id: string; runId: string; repo: string; number: number; headSha: string; confirmFailedChecks: boolean; version: string
}

const eligibleIntents = `FROM thread_pull_merge_intents i
      JOIN agent_runs r ON r.id=i."runId" AND r."userId"=i."ownerId" AND r."workspaceId"=i."workspaceId"
      JOIN run_publications p ON p."runId"=r.id AND p."userId"=r."userId" AND p.status='published'
        AND p."issueId"=r."issueId" AND p."issueId"=i."taskId"
        AND p."pullRequest"->>'url'='https://github.com/'||i.repo||'/pull/'||i.number
      JOIN issues task ON task.id=p."issueId" AND task."workspaceId"=r."workspaceId" AND ${activeTask}
      WHERE i."ownerId"=$1 AND i."runId"=ANY($2::uuid[]) AND i.state='armed'
        AND (r."botId" IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=r."botId" AND b."workspaceId"=r."workspaceId" AND b."ownerId"=r."userId"))
        AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL`

async function settle(database: Pick<Pool, 'query'>, ownerId: string, intent: Intent, outcome: PullMergeResult) {
  const merged = outcome.kind === 'merged'
  const failure = outcome.kind === 'refused' && TERMINAL_REFUSALS.has(outcome.code) ? outcome.code : null
  if (!merged && !failure) return false
  const saved = await database.query(
    `UPDATE thread_pull_merge_intents SET state=$4,"mergeCommitSha"=$5,"failCode"=$6,"updatedAt"=now()
     WHERE id=$1 AND "ownerId"=$2 AND state='armed' AND xmin::text=$3`,
    [intent.id, ownerId, intent.version, merged ? 'merged' : 'failed', merged ? outcome.mergeCommitSha : null, failure])
  return Boolean(saved.rowCount)
}

/** Hold the same row that cancellation updates until GitHub answers and
 * settlement commits. All slow readiness reads happen before this lock. */
async function submitIfArmed(database: Pick<Pool, 'connect'>, ownerId: string, intent: Intent,
  submit: () => Promise<PullMergeResult>): Promise<PullMergeResult> {
  return writeTransaction<PullMergeResult>(database, async client => {
    const locked = await client.query(
      `SELECT i.id ${eligibleIntents} AND i.id=$3 AND i.xmin::text=$4
       FOR UPDATE OF i SKIP LOCKED FOR SHARE OF task,r,p SKIP LOCKED`,
      [ownerId, [intent.runId], intent.id, intent.version])
    if (!locked.rowCount) return { kind: 'refused', code: 'githubMergeBlocked' }
    const outcome = await submit()
    await settle(client, ownerId, intent, outcome)
    return outcome
  })
}

/** Try every armed intent on these runs once. Still-blocked pulls stay armed;
 * merged pulls record their commit; terminal refusals close the intent. */
export async function drainThreadPullMergeIntents(database: Pick<Pool, 'query' | 'connect'>,
  ownerId: string, runIds: readonly string[], budget = { deadline: Date.now() + 50_000 }): Promise<ThreadPullMergeResult[]> {
  if (!runIds.length) return []
  const { rows } = await database.query<Intent>(
    `SELECT i.id,i."runId",i.repo,i.number,i."headSha",i."confirmFailedChecks",i.xmin::text AS version
     ${eligibleIntents} ORDER BY i."createdAt"`, [ownerId, [...runIds]])
  const deps = pullMergeDependencies(budget)
  const results: ThreadPullMergeResult[] = []
  for (const intent of rows) {
    if (Date.now() >= budget.deadline) break
    const pull = { repo: intent.repo, number: intent.number }
    let submitted = false
    let outcome
    try {
      outcome = await mergePullRequest(ownerId, {
        ...pull, expectedHeadSha: intent.headSha, confirmFailedChecks: intent.confirmFailedChecks,
      }, deps, async submit => {
        const result = await submitIfArmed(database, ownerId, intent, submit)
        submitted = true
        return result
      })
    } catch {
      results.push({ ...pull, outcome: 'armed', code: null })
      continue
    }
    if (outcome.kind === 'merged' || (outcome.kind === 'refused' && TERMINAL_REFUSALS.has(outcome.code))) {
      // GitHub may already have merged or closed the PR before submission.
      if (!submitted && !await settle(database, ownerId, intent, outcome)) continue
      await threadChanged(database, intent.runId)
      results.push(outcome.kind === 'merged'
        ? { ...pull, outcome: 'merged', code: outcome.mergeCommitSha }
        : { ...pull, outcome: 'failed', code: outcome.code })
    } else {
      results.push({ ...pull, outcome: 'armed', code: outcome.kind === 'refused' ? outcome.code : null })
    }
  }
  return results
}
