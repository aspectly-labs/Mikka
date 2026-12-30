import 'server-only'
import { THREAD_PULL_PAGE_SIZE } from './thread-pull-limits'
import type { Pool } from 'pg'
import { withPoolTransaction } from './db/pool-transaction'
import { armDueTimerSoon } from './due-timer'
import { GitHubAccessError } from './github/user-access-error'
import { publishedThreadPull } from './tenant-data/thread-bindings'
import { threadChanged } from './live/panels'
import { threadPullMergeInput, type ThreadPullMergeInput, type PullMergeResult } from './pull-directory-mutations'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, runPublications, threads } from './db/schema'
import { jsonbSafeUuidSql } from './primitives/jsonb-predicates'
import { withRunWorkspace } from './run-completion'
import { mergePullRequest, pullMergeDependencies } from '@/lib/github/pull-merge'

const dialect = new PgDialect()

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

/** Read the original PR receipts through the user's current durable Thread,
 * never using a historical Task UUID or a list of caller-supplied Runs as authority. */
export async function listThreadPulls(database: Pick<Pool, 'query'>, scope: {
  ownerId: string; workspaceId: string; threadId: string; runId: string; issueId: string | null
}): Promise<ThreadPullRef[]> {
  return await withRunWorkspace(scope.ownerId, scope.workspaceId, () => readThreadPulls(database, scope)) ?? []
}

async function readThreadPulls(database: Pick<Pool, 'query'>, { ownerId, workspaceId, threadId, runId, issueId }: {
  ownerId: string; workspaceId: string; threadId: string; runId: string; issueId: string | null
}) {
  const query = dialect.sqlToQuery(sql`SELECT p."runId",p."issueId",p."pullRequest",i.state AS "intentState",
      (r."issueId" IS NOT NULL AND r."threadReplacedBy" IS NULL AND t.archived_at IS NULL) AS "liveTask"
     FROM ${threads} t
     JOIN ${agentRuns} r ON r.thread_id=t.id AND r."userId"=t.owner_id AND r."workspaceId"=t.workspace_id
     JOIN ${runPublications} p ON p."runId"=r.id AND p."userId"=r."userId"
     LEFT JOIN LATERAL (
       SELECT i.state FROM thread_pull_merge_intents i JOIN ${agentRuns} x ON x.id=i."runId" AND x.thread_id=t.id
       WHERE i."ownerId"=t.owner_id AND i."workspaceId"=t.workspace_id AND i."taskId"=r."issueId"
         AND lower(rtrim(p."pullRequest"->>'url','/'))=lower('https://github.com/'||i.repo||'/pull/'||i.number)
       ORDER BY (i.state='armed') DESC,i."updatedAt" DESC LIMIT 1
     ) i ON true
     WHERE t.id=${threadId}::uuid AND t.owner_id=${ownerId} AND t.workspace_id=${workspaceId}::uuid AND t.issue_id IS NOT DISTINCT FROM ${issueId}::uuid
       AND EXISTS (SELECT 1 FROM ${agentRuns} seed WHERE seed.id=${runId}::uuid AND seed.thread_id=t.id AND seed."userId"=t.owner_id AND seed."workspaceId"=t.workspace_id AND seed."deletedAt" IS NULL)
       AND (SELECT count(*) FROM ${agentRuns} m WHERE m.thread_id=t.id AND m."userId"=t.owner_id AND m."workspaceId"=t.workspace_id
         AND m."issueId" IS NOT DISTINCT FROM t.issue_id AND m.kind<>'group_chat'
         AND NOT EXISTS (SELECT 1 FROM ${agentRuns} parent WHERE parent.thread_id=t.id AND parent."userId"=m."userId"
           AND parent."workspaceId"=m."workspaceId" AND parent."issueId" IS NOT DISTINCT FROM m."issueId" AND parent.kind<>'group_chat'
           AND parent.id IN (${sql.raw(jsonbSafeUuidSql('m."questionContinuation"', 'originRunId'))}, m."retryOf", m."continuesRunId"))) = 1
       AND r."issueId" IS NOT DISTINCT FROM t.issue_id AND (t.issue_id IS NULL OR p."issueId"=t.issue_id)
       AND r."deletedAt" IS NULL AND r.kind<>'group_chat' AND p."pullRequest"->>'url' IS NOT NULL
       AND (p.status='published' OR (r."issueId" IS NULL AND p.status IN ('pending','processing')))
     ORDER BY p."updatedAt" DESC,p."runId" LIMIT ${THREAD_PULL_PAGE_SIZE}`)
  const { rows } = await database.query<{
    runId: string; issueId: string; pullRequest: { url?: unknown; title?: unknown; state?: unknown; headSha?: unknown } | null
    intentState: string | null; liveTask: boolean
  }>(query.sql, query.params)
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
      headSha: row.liveTask && typeof row.pullRequest?.headSha === 'string' ? row.pullRequest.headSha : null,
      autoMerge: row.liveTask && row.intentState === 'armed',
      mergeIntentState: row.liveTask ? (row.intentState as ThreadPullRef['mergeIntentState']) ?? null : null,
    })
  }
  return pulls
}

type Target = { repo: string; number: number }
type Intent = Target & { id: string; ownerId: string; workspaceId: string; runId: string; taskId: string; headSha: string }
type Saved = { id: string; runId: string; state: 'armed' | 'cancelled' }

export async function setThreadPullMergeIntent(database: Pool, ownerId: string, workspaceId: string | null,
  runIds: readonly string[], input: ThreadPullMergeInput) {
  if (!workspaceId || !runIds.length || !threadPullMergeInput.safeParse(input).success) return null
  const saved = await withPoolTransaction(database, async client => {
    const pub = await publishedThreadPull(client, {
      ownerId, workspaceId, runIds, repo: input.repo, number: input.number, headSha: input.enabled ? input.headSha : null,
    })
    if (!pub) return null
    const { rows } = await client.query<Saved>(`UPDATE thread_pull_merge_intents SET state='cancelled',"updatedAt"=now()
      WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "runId"=ANY($3::uuid[]) AND lower(repo)=lower($4)
        AND number=$5 AND state='armed' RETURNING id,"runId",state`,
    [ownerId, workspaceId, runIds, input.repo, input.number])
    if (!input.enabled) return rows[0] ?? null
    // Each arm gets a new identity, even when the same SHA is re-armed.
    const armed = await client.query<Saved>(`INSERT INTO thread_pull_merge_intents
      (id,"ownerId","workspaceId","taskId","runId",repo,number,"headSha")
      VALUES (gen_random_uuid(),$1,$2,$3,$4,lower($5),$6,$7)
      ON CONFLICT ("runId",repo,number) DO UPDATE SET id=excluded.id,"headSha"=excluded."headSha",
        "taskId"=excluded."taskId","confirmFailedChecks"=false,state='armed',"failCode"=NULL,"mergeCommitSha"=NULL,"updatedAt"=now()
      WHERE thread_pull_merge_intents."ownerId"=excluded."ownerId" AND thread_pull_merge_intents."workspaceId"=excluded."workspaceId"
      RETURNING id,"runId",state`, [ownerId, workspaceId, pub.issueId, pub.runId, input.repo, input.number, input.headSha])
    return armed.rows[0] ?? null
  })
  if (saved?.state === 'armed') armDueTimerSoon('run-recovery')
  if (saved) await threadChanged(database, saved.runId)
  return saved
}

async function attempt(database: Pool, intent: Intent, deadline: number): Promise<ThreadPullMergeResult | null> {
  const { ownerId, workspaceId, repo, number, headSha } = intent
  const receipt = await withRunWorkspace(ownerId, workspaceId, () => publishedThreadPull(database, intent))
  if (!receipt) return null
  const moved: PullMergeResult = { kind: 'refused', code: 'githubMergeHeadMoved' }
  const settle = (submit: () => Promise<PullMergeResult>) => withRunWorkspace(ownerId, workspaceId, () =>
    withPoolTransaction(database, async client => {
      const current = await publishedThreadPull(client, { ...intent, lock: true })
      if (!current) return null
      // Hold the intent and receipt through the SHA-bound write and settlement.
      const result = current.headSha === headSha ? await submit() : moved
      const merged = result.kind === 'merged'
      const failed = result.kind === 'refused' && TERMINAL_REFUSALS.has(result.code)
      if (merged || failed) await client.query(`UPDATE thread_pull_merge_intents
        SET state=$2,"mergeCommitSha"=$3,"failCode"=$4,"updatedAt"=now() WHERE id=$1 AND state='armed'`,
      [intent.id, merged ? 'merged' : 'failed', merged ? result.mergeCommitSha : null, failed ? result.code : null])
      return result
    }))
  const result = receipt.headSha !== headSha ? await settle(async () => moved)
    : await mergePullRequest(ownerId, { repo, number, expectedHeadSha: headSha }, pullMergeDependencies({ deadline }), settle)
  if (!result) return null
  const code = result.kind === 'merged' ? result.mergeCommitSha : result.kind === 'refused' ? result.code : null
  const outcome = result.kind === 'merged' ? 'merged' : code && TERMINAL_REFUSALS.has(code) ? 'failed' : 'armed'
  if (outcome !== 'armed') await threadChanged(database, intent.runId)
  return { repo, number, outcome, code }
}

export async function drainThreadPullMergeIntents(database: Pool, ownerId: string, runIds: readonly string[],
  id?: string, deadline = Date.now() + 50_000): Promise<ThreadPullMergeResult[]> {
  if (!runIds.length) return []
  const { rows } = await database.query<Intent>(
    `SELECT id,"ownerId","workspaceId","taskId","runId",repo,number,"headSha" FROM thread_pull_merge_intents
      WHERE "ownerId"=$1 AND "runId"=ANY($2::uuid[]) AND state='armed' AND ($3::uuid IS NULL OR id=$3)
      ORDER BY "createdAt"`, [ownerId, runIds, id])
  const results: ThreadPullMergeResult[] = []
  for (const intent of rows) {
    if (Date.now() >= deadline) break
    try {
      const result = await attempt(database, intent, deadline)
      if (result) results.push(result)
    } catch (error) {
      if (!(error instanceof GitHubAccessError || error instanceof DOMException)) throw error
      results.push({ repo: intent.repo, number: intent.number, outcome: 'armed', code: 'githubUnavailable' })
    }
  }
  return results
}
