import 'server-only'
import { THREAD_PULL_PAGE_SIZE } from './thread-pull-limits'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { alias, PgDialect } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { bots, issues } from '@/lib/db/schema'
import { mergePullRequest, pullMergeDependencies } from '@/lib/github/pull-merge'
import { threadChanged } from '@/lib/live/panels'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { jsonbPath, jsonbText } from '@/lib/primitives/jsonb-predicates'
import { threadPullMergeInput, type ThreadPullMergeInput, type PullMergeResult } from '@/lib/pull-directory'
import { resourceAccessPredicate } from '@/lib/resource-access/predicate'
import { publishedThreadPull } from './thread-pull-scope'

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
     ORDER BY p."updatedAt" DESC,p."runId" LIMIT $3`,
    [[...runIds], ownerId, THREAD_PULL_PAGE_SIZE])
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

const dialect = new PgDialect()
const task = alias(issues, 'task')

/** Recheck the publisher's task access both when arming and at submission.
 * The numbering trigger can create attrs.mikka alongside a legacy deletion. */
function mergeAuthority(ownerId: string) {
  return sql`r."userId"=${ownerId} AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
    AND ${jsonbText(jsonbPath(task.content, 'attrs', 'mikka'), 'deletedAt')} IS NULL
    AND ${jsonbText(jsonbPath(task.content, 'attrs', 'orvilo'), 'deletedAt')} IS NULL
    AND ${resourceAccessPredicate(ownerId, task.workspaceId, 'task', task.id)}
    AND (r."botId" IS NULL OR EXISTS (SELECT 1 FROM ${bots} b
      WHERE b.id=r."botId" AND b."workspaceId"=r."workspaceId" AND b."ownerId"=r."userId"))`
}

/** Arm or clear the intent for one pull the thread published. The pull must
 * be a publication receipt of this chain — an intent can never be planted on
 * a pull the thread did not produce. */
export async function setThreadPullMergeIntent(database: Pick<Pool, 'query'>,
  ownerId: string, workspaceId: string | null, taskId: string | null, runId: string,
  input: ThreadPullMergeInput,
  chain: readonly string[] = [runId]): Promise<ThreadPullRef['mergeIntentState']> {
  if (!threadPullMergeInput.safeParse(input).success) return null
  const url = `https://github.com/${input.repo}/pull/${input.number}`
  if (input.enabled) {
    if (!workspaceId || !taskId) return null
    const query = dialect.sqlToQuery(sql`WITH eligible AS (
         SELECT r.id AS "runId",r."userId" AS "ownerId",r."workspaceId",task.id AS "taskId"
         ${publishedThreadPull}
         WHERE r.id=${runId} AND r."workspaceId"=${workspaceId} AND task.id=${taskId}
           AND p."pullRequest"->>'url'=${url} AND ${mergeAuthority(ownerId)}
         FOR SHARE OF task,r,p
       ), saved AS (
         INSERT INTO thread_pull_merge_intents AS i
           (id,"ownerId","workspaceId","taskId","runId",repo,number,"headSha","confirmFailedChecks",state)
         SELECT ${randomUUID()}::uuid,"ownerId","workspaceId","taskId","runId",${input.repo},${input.number}::integer,
           ${input.headSha},${!!input.confirmFailedChecks}::boolean,'armed' FROM eligible
         ON CONFLICT ("runId",repo,number) DO UPDATE SET "headSha"=excluded."headSha",
           "confirmFailedChecks"=excluded."confirmFailedChecks",state='armed',"failCode"=NULL,"mergeCommitSha"=NULL,
           "taskId"=excluded."taskId","updatedAt"=now()
         WHERE i."ownerId"=excluded."ownerId" AND i."workspaceId"=excluded."workspaceId"
         RETURNING i."runId",i."ownerId",i."workspaceId",i.repo,i.number
       ), superseded AS (
         UPDATE thread_pull_merge_intents i SET state='cancelled',"updatedAt"=now() FROM saved s
         WHERE i."ownerId"=s."ownerId" AND i."workspaceId"=s."workspaceId"
           AND i."runId"=ANY(${sql.param(chain)}::uuid[]) AND i."runId"<>s."runId"
           AND i.repo=s.repo AND i.number=s.number AND i.state='armed'
       )
       SELECT "runId" FROM saved`)
    const saved = await database.query(query.sql, query.params)
    if (!saved.rowCount) return null
    await threadChanged(database, runId)
    return 'armed'
  }
  const cancelled = await database.query<{ runId: string }>(
    `UPDATE thread_pull_merge_intents SET state='cancelled',"updatedAt"=now()
      WHERE "runId"=ANY($1::uuid[]) AND "ownerId"=$2 AND repo=$3 AND number=$4 AND state='armed'
        AND "workspaceId"=$5 AND EXISTS (SELECT 1 FROM run_publications
          WHERE "runId"=$6 AND "userId"=$2 AND "pullRequest"->>'url'=$7)
      RETURNING "runId"`,
    [chain, ownerId, input.repo, input.number, workspaceId, runId, url])
  if (!cancelled.rowCount) return null
  for (const row of cancelled.rows) await threadChanged(database, row.runId)
  return 'cancelled'
}

type Intent = {
  id: string; workspaceId: string; runId: string; repo: string; number: number; headSha: string; confirmFailedChecks: boolean; version: string
}

function eligibleIntents(ownerId: string, runIds: readonly string[], workspaceId?: string) {
  return sql`${publishedThreadPull}
    JOIN thread_pull_merge_intents i ON i."runId"=r.id AND i."ownerId"=r."userId"
      AND i."workspaceId"=r."workspaceId" AND i."taskId"=task.id
      AND p."pullRequest"->>'url'='https://github.com/'||i.repo||'/pull/'||i.number
    WHERE i."runId"=ANY(${sql.param(runIds)}::uuid[]) AND i.state='armed'
      ${workspaceId === undefined ? sql`` : sql`AND i."workspaceId"=${workspaceId}`}
      AND ${mergeAuthority(ownerId)}`
}

async function settle(database: Pick<Pool, 'query'>, ownerId: string, intent: Intent, outcome: PullMergeResult) {
  const merged = outcome.kind === 'merged'
  const failure = outcome.kind === 'refused' && TERMINAL_REFUSALS.has(outcome.code) ? outcome.code : null
  if (!merged && !failure) return false
  const saved = await database.query(
    `UPDATE thread_pull_merge_intents SET state=$4,"mergeCommitSha"=$5,"failCode"=$6,"updatedAt"=now()
     WHERE id=$1 AND "ownerId"=$2 AND state='armed' AND xmin::text=$3 AND "workspaceId"=$7 AND "runId"=$8`,
    [intent.id, ownerId, intent.version, merged ? 'merged' : 'failed', merged ? outcome.mergeCommitSha : null, failure,
      intent.workspaceId, intent.runId])
  return Boolean(saved.rowCount)
}

/** Hold the same row that cancellation updates until GitHub answers and
 * settlement commits. All slow readiness reads happen before this lock. */
async function submitIfArmed(database: Pick<Pool, 'connect'>, ownerId: string, intent: Intent,
  submit: () => Promise<PullMergeResult>): Promise<PullMergeResult> {
  return writeTransaction<PullMergeResult>(database, async client => {
    const query = dialect.sqlToQuery(sql`SELECT i.id ${eligibleIntents(ownerId, [intent.runId], intent.workspaceId)}
      AND i.id=${intent.id} AND i.xmin::text=${intent.version}
      FOR UPDATE OF i SKIP LOCKED FOR SHARE OF task,r,p SKIP LOCKED`)
    const locked = await client.query(query.sql, query.params)
    if (!locked.rowCount) return { kind: 'refused', code: 'githubMergeBlocked' }
    const outcome = await submit()
    await settle(client, ownerId, intent, outcome)
    return outcome
  })
}

/** Try every armed intent on these runs once. Still-blocked pulls stay armed;
 * merged pulls record their commit; terminal refusals close the intent. */
export async function drainThreadPullMergeIntents(database: Pick<Pool, 'query' | 'connect'>,
  ownerId: string, runIds: readonly string[], budget = { deadline: Date.now() + 50_000 }, workspaceId?: string): Promise<ThreadPullMergeResult[]> {
  if (!runIds.length) return []
  const query = dialect.sqlToQuery(sql`SELECT i.id,i."workspaceId",i."runId",i.repo,i.number,
    i."headSha",i."confirmFailedChecks",i.xmin::text AS version
    ${eligibleIntents(ownerId, runIds, workspaceId)} ORDER BY i."createdAt"`)
  const { rows } = await database.query<Intent>(query.sql, query.params)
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
