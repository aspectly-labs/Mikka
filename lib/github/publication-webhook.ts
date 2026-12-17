import 'server-only'
import type { Pool } from 'pg'
import { z } from 'zod'
import { githubPullRequestKey } from '@/lib/issue-metadata'
import { pool } from '@/lib/db'
import { factoryCommitted } from '@/lib/live/factory'
import { pullRequestStatusChanged } from '@/lib/live/pull-requests'
import { runListChanged } from '@/lib/live/lists'
import { reviewCheckEvent } from './review-checks'
import { jsonbFlagIsTrueSql, jsonbSafeNumericExprSql, jsonbSafeNumericSql } from '../primitives/jsonb-predicates'

const pullRequestEvent = z.object({
  action: z.string().optional(),
  before: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(), after: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
  repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  pull_request: z.object({
    number: z.number().int().positive(),
    html_url: z.url(), title: z.string().max(256),
    state: z.enum(['open', 'closed']), draft: z.boolean(), merged_at: z.string().nullable(),
    additions: z.number().int().nonnegative().optional(), deletions: z.number().int().nonnegative().optional(),
    changed_files: z.number().int().nonnegative().optional(),
    head: z.object({ sha: z.string().regex(/^[a-f0-9]{40,64}$/i), ref: z.string().min(1).max(1024).optional() }).optional(),
    updated_at: z.iso.datetime({ offset: true }).optional(),
    created_at: z.iso.datetime({ offset: true }).optional(),
    user: z.object({ login: z.string().max(100) }).nullable().optional(),
  }),
})

const reviewEvent = z.object({ repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  pull_request: z.object({ number: z.number().int().positive(), html_url: z.url() }) })

/** The already verified review webhook names an existing delivery. It never
 * copies a review body or changes approval/merge state from event contents. */
export async function invalidatePublishedPullReview(payload: unknown, database: Pick<Pool, 'query'> = pool) {
  const parsed = reviewEvent.safeParse(payload)
  if (!parsed.success) return
  const { repository, pull_request: pull } = parsed.data
  const url = `https://github.com/${repository.full_name}/pull/${pull.number}`
  if (pull.html_url !== url) return
  const { rows } = await database.query<{ issueId: string }>(`SELECT DISTINCT p."issueId" FROM run_publications p
    JOIN agent_runs r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
    WHERE p.status='published' AND p."remoteKey"=$1 AND lower(rtrim(p."pullRequest"->>'url','/'))=$2 AND p."issueId" IS NOT NULL LIMIT 50`,
  [`v2/github.com/${repository.full_name.toLowerCase()}`, githubPullRequestKey(url)])
  await pullRequestStatusChanged(database, rows.map(row => row.issueId))
}

/**
 * The PR's line counts on the tasks its delivery belongs to, as the thread
 * card's PR list shows them. Only the counts of that one PR change, only when
 * they differ, and each change is a task version by the GitHub webhook, like
 * any other system write. Its state on the task is left as it was.
 */
const RECORD_LINE_COUNTS = `
WITH delivered AS (
  SELECT DISTINCT "issueId" FROM run_publications WHERE lower(rtrim("pullRequest"->>'url','/'))=$1
), locked AS MATERIALIZED (
  -- Match publication settlement's issue-before-publication lock order.
  SELECT i.id FROM issues i JOIN delivered d ON d."issueId"=i.id ORDER BY i.id FOR UPDATE OF i
), current AS MATERIALIZED (
  -- Recheck the exact metadata after obtaining the publication lock. A newer
  -- webhook can run between the two statements; its line counts must win.
  SELECT p."issueId" FROM run_publications p JOIN locked i ON i.id=p."issueId"
  WHERE lower(rtrim(p."pullRequest"->>'url','/'))=$1 AND p."pullRequest" @> $3::jsonb FOR SHARE OF p
), target AS (
  SELECT i.id FROM issues i WHERE i.id IN (SELECT "issueId" FROM current) AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(coalesce(i.content #> '{attrs,mikka,pullRequests}','[]'::jsonb)) e
    WHERE lower(rtrim(e->>'url','/'))=$1 AND (e->'additions' IS DISTINCT FROM $2::jsonb->'additions' OR e->'deletions' IS DISTINCT FROM $2::jsonb->'deletions')
  )
  FOR UPDATE OF i
), saved AS (
  UPDATE issues i SET content=jsonb_set(i.content,'{attrs,mikka,pullRequests}',(
      SELECT jsonb_agg(CASE WHEN lower(rtrim(e->>'url','/'))=$1 THEN e || $2::jsonb ELSE e END ORDER BY n)
      FROM jsonb_array_elements(i.content #> '{attrs,mikka,pullRequests}') WITH ORDINALITY AS list(e,n))),
    revision=i.revision+1, "updatedAt"=now()
  FROM target WHERE i.id=target.id
  RETURNING i.id, i."userId", i.revision, i.title, i.content, i.status, i.priority
)
INSERT INTO issue_versions (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id)
SELECT gen_random_uuid(), id, "userId", revision, title, content, status, priority, 'system', 'github-webhook' FROM saved`

const REVIEW_CHECK_MISS_TTL_MS = 5 * 60 * 1000
const REVIEW_CHECK_MISS_MAX_ENTRIES = 1000
const reviewCheckMisses = new WeakMap<Pick<Pool, 'query'>, { generation: number; entries: Map<string, number> }>()
const reviewCheckMissKey = (repository: string, headSha: string) => `${repository.toLowerCase()}\0${headSha.toLowerCase()}`

function reviewCheckMissState(database: Pick<Pool, 'query'>) {
  let state = reviewCheckMisses.get(database)
  if (!state) {
    state = { generation: 0, entries: new Map() }
    reviewCheckMisses.set(database, state)
  }
  return state
}

function isReviewCheckMiss(database: Pick<Pool, 'query'>, repository: string, headSha: string, now = Date.now()) {
  const state = reviewCheckMisses.get(database)
  if (!state) return false
  const key = reviewCheckMissKey(repository, headSha)
  const expiresAt = state.entries.get(key)
  if (expiresAt === undefined) return false
  if (expiresAt > now) return true
  state.entries.delete(key)
  return false
}

function recordReviewCheckMiss(database: Pick<Pool, 'query'>, repository: string, headSha: string, generation: number, now = Date.now()) {
  const state = reviewCheckMissState(database)
  if (state.generation !== generation) return
  const key = reviewCheckMissKey(repository, headSha)
  if (!state.entries.has(key) && state.entries.size >= REVIEW_CHECK_MISS_MAX_ENTRIES) {
    for (const [entryKey, expiresAt] of state.entries) if (expiresAt <= now) state.entries.delete(entryKey)
    if (state.entries.size >= REVIEW_CHECK_MISS_MAX_ENTRIES) {
      const oldest = state.entries.keys().next().value
      if (oldest !== undefined) state.entries.delete(oldest)
    }
  }
  state.entries.delete(key)
  state.entries.set(key, now + REVIEW_CHECK_MISS_TTL_MS)
}

function clearReviewCheckMiss(repository: string, headSha: string, database: Pick<Pool, 'query'> = pool) {
  const state = reviewCheckMissState(database)
  state.generation++
  state.entries.delete(reviewCheckMissKey(repository, headSha))
}

export function clearReviewCheckMissForPullRequest(
  pullRequest: { url?: string | null; headSha?: string | null } | null | undefined,
  database: Pick<Pool, 'query'> = pool,
) {
  if (!pullRequest?.url || !pullRequest.headSha) return
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/i.exec(pullRequest.url)
  if (match) clearReviewCheckMiss(match[1], pullRequest.headSha, database)
}

/** Called only after verification of the GitHub webhook signature. Updates only
 * deliveries already associated with this exact repository and PR URL, and the
 * tasks those deliveries belong to. A delivery that changes nothing stored
 * writes nothing; a PR Mikka never delivered costs one statement (#1212). */
export async function refreshPublishedPullRequest(event: string, payload: unknown, database: Pick<Pool, 'query'> = pool) {
  if (event !== 'pull_request') {
    const delta = reviewCheckEvent(event, payload)
    if (!delta) return
    if (isReviewCheckMiss(database, delta.repository, delta.headSha)) return
    const generation = reviewCheckMissState(database).generation
    // One atomic update prevents concurrent runs/statuses from losing each
    // other's entries. IDs order reruns, and terminal states never regress on
    // redelivery. Only the exact repository and current PR head can change.
    const { rows } = await database.query<{ matched: boolean; id: string | null }>(`WITH matched AS (
      SELECT "runId" FROM run_publications
      WHERE starts_with(lower("pullRequest"->>'url'),$1) AND "pullRequest"->>'headSha'=$2
    ), saved AS (
      UPDATE run_publications p SET "pullRequest"=jsonb_set(p."pullRequest",'{reviewChecks}',jsonb_build_object(
        'headSha',$2::text,'complete',CASE WHEN p."pullRequest"#>>'{reviewChecks,headSha}'=$2 THEN ${jsonbFlagIsTrueSql(`p."pullRequest"->'reviewChecks'`, 'complete')} ELSE false END,
        'updatedAt',greatest(coalesce(p."pullRequest"#>>'{reviewChecks,updatedAt}',''),$4::jsonb->>'at'),
        'entries',(CASE WHEN p."pullRequest"#>>'{reviewChecks,headSha}'=$2 THEN coalesce(p."pullRequest"#>'{reviewChecks,entries}','{}'::jsonb) ELSE '{}'::jsonb END)||jsonb_build_object($3::text,$4::jsonb))),"updatedAt"=now()
      WHERE p."runId" IN (SELECT "runId" FROM matched)
        AND starts_with(lower(p."pullRequest"->>'url'),$1) AND p."pullRequest"->>'headSha'=$2
        AND (p."pullRequest"#>>'{reviewChecks,headSha}' IS DISTINCT FROM $2 OR p."pullRequest"#>ARRAY['reviewChecks','entries',$3] IS NULL
          OR (${jsonbSafeNumericExprSql(`p."pullRequest"#>>ARRAY['reviewChecks','entries',$3,'id']`)})<(${jsonbSafeNumericSql('$4::jsonb', 'id')})
          OR ((${jsonbSafeNumericExprSql(`p."pullRequest"#>>ARRAY['reviewChecks','entries',$3,'id']`)})=(${jsonbSafeNumericSql('$4::jsonb', 'id')})
            AND p."pullRequest"#>>ARRAY['reviewChecks','entries',$3,'state']<>$4::jsonb->>'state'
            AND (p."pullRequest"#>>ARRAY['reviewChecks','entries',$3,'state']='pending'
              OR ($4::jsonb->>'state'<>'pending' AND (p."pullRequest"#>>ARRAY['reviewChecks','entries',$3,'at'])<($4::jsonb->>'at')))))
      RETURNING p."runId",p."userId"
    ), tasks AS (
      SELECT DISTINCT t.id FROM saved p JOIN factory_candidates c ON c."runId"=p."runId"
      JOIN factory_tasks t ON t.id=c."taskId" AND t."candidateId"=c.id AND t."userId"=p."userId"
    ) SELECT EXISTS (SELECT 1 FROM matched) AS matched, t.id FROM (SELECT 1) _ LEFT JOIN tasks t ON true`,
    [`https://github.com/${delta.repository.toLowerCase()}/pull/`, delta.headSha, delta.key, JSON.stringify(delta.check)])
    if (!rows[0]?.matched) {
      recordReviewCheckMiss(database, delta.repository, delta.headSha, generation)
      return
    }
    await Promise.all(rows.flatMap(row => row.id ? [factoryCommitted(row.id)] : []))
    return
  }
  const parsed = pullRequestEvent.safeParse(payload)
  if (!parsed.success) return
  const { repository, pull_request: pr } = parsed.data
  const transition = parsed.data.action === 'synchronize' && parsed.data.before && parsed.data.after ? parsed.data : null
  if (transition && pr.head?.sha.toLowerCase() !== transition.after!.toLowerCase()) return
  const before = transition?.before?.toLowerCase() ?? null
  const url = `https://github.com/${repository.full_name}/pull/${pr.number}`
  if (pr.html_url !== url) return
  const key = githubPullRequestKey(url)
  const state = pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open'
  const lines = pr.additions !== undefined && pr.deletions !== undefined ? { additions: pr.additions, deletions: pr.deletions } : null
  const patch = JSON.stringify({ title: pr.title, state, ...lines,
    ...(pr.merged_at && Number.isFinite(Date.parse(pr.merged_at)) ? { mergedAt: new Date(pr.merged_at).toISOString() } : {}),
    ...(pr.changed_files === undefined ? {} : { changedFiles: pr.changed_files }),
    ...(pr.head ? { headSha: pr.head.sha.toLowerCase(), ...(pr.head.ref ? { branch: pr.head.ref } : {}) } : {}),
    ...(pr.updated_at ? { githubUpdatedAt: new Date(pr.updated_at).toISOString() } : {}),
    ...(pr.user?.login ? { author: pr.user.login } : {}), ...(pr.created_at ? { createdAt: new Date(pr.created_at).toISOString() } : {}) })
  const { rows } = await database.query<{ id: string | null; issueId: string | null; runId: string; changed: boolean }>(`WITH matched AS (
      SELECT "runId","userId","issueId" FROM run_publications WHERE lower(rtrim("pullRequest"->>'url','/'))=$1
        AND (NOT $2::jsonb ? 'githubUpdatedAt' OR coalesce("pullRequest"->>'githubUpdatedAt','')<=$2::jsonb->>'githubUpdatedAt')
        AND ($3::text IS NULL OR "pullRequest"->>'headSha' IS NULL OR "pullRequest"->>'headSha' IN ($3,$2::jsonb->>'headSha'))
        AND ($3::text IS NOT NULL OR "pullRequest"->>'headSha' IS NULL OR NOT $2::jsonb ? 'headSha' OR "pullRequest"->>'headSha'=$2::jsonb->>'headSha'
          OR coalesce("pullRequest"->>'githubUpdatedAt','')<coalesce($2::jsonb->>'githubUpdatedAt','~'))
      ORDER BY "runId" FOR UPDATE
    ), saved AS (
      UPDATE run_publications SET "pullRequest"=(CASE
        WHEN $2::jsonb ? 'headSha' AND "pullRequest"->>'headSha' IS DISTINCT FROM $2::jsonb->>'headSha'
        THEN "pullRequest"-'reviewChecks'-'additions'-'deletions'-'changedFiles' ELSE "pullRequest" END) || $2::jsonb,"updatedAt"=now()
      WHERE lower(rtrim("pullRequest"->>'url','/'))=$1 AND NOT "pullRequest" @> $2::jsonb
        AND "runId" IN (SELECT "runId" FROM matched)
        AND (NOT $2::jsonb ? 'githubUpdatedAt' OR coalesce("pullRequest"->>'githubUpdatedAt','')<=$2::jsonb->>'githubUpdatedAt')
        AND ($3::text IS NULL OR "pullRequest"->>'headSha' IS NULL OR "pullRequest"->>'headSha' IN ($3,$2::jsonb->>'headSha'))
        AND ($3::text IS NOT NULL OR "pullRequest"->>'headSha' IS NULL OR NOT $2::jsonb ? 'headSha' OR "pullRequest"->>'headSha'=$2::jsonb->>'headSha'
          OR coalesce("pullRequest"->>'githubUpdatedAt','')<coalesce($2::jsonb->>'githubUpdatedAt','~')) RETURNING "runId"
    ) SELECT DISTINCT t.id,p."issueId",p."runId",(s."runId" IS NOT NULL) AS changed FROM matched p
      LEFT JOIN saved s ON s."runId"=p."runId"
      LEFT JOIN factory_candidates c ON c."runId"=p."runId"
      LEFT JOIN factory_tasks t ON t.id=c."taskId" AND t."candidateId"=c.id AND t."userId"=p."userId"`,
    [key, patch, before])
  if (!rows.length) return
  if (pr.head?.sha) clearReviewCheckMiss(repository.full_name, pr.head.sha, database)
  const tasks = [...new Set(rows.flatMap(row => row.id && row.changed ? [row.id] : []))].map(id => ({ id }))
  // Directory pages subscribe to their existing owner-scoped thread list. No PR payload is broadcast.
  await Promise.all([...new Set(rows.filter(row => row.changed).map(row => row.runId))].map(id => runListChanged(database, id, true)))
  // The PR badge on each task it was delivered on asks GitHub again (#1212); the state itself never crosses.
  await pullRequestStatusChanged(database, rows.flatMap(row => row.issueId ? [row.issueId] : []))
  // The task's metadata copy is the single source the Factory read prefers (#1863): mirror the
  // new state there, under each issue's own tenant. Every matched delivery is considered, not
  // only ones this event changed, so a redelivery still repairs a mirror that failed before.
  const metaIssues = [...new Set(rows.flatMap(row => row.issueId ? [row.issueId] : []))]
  if (metaIssues.length) {
    await database.query(
      `WITH locked AS MATERIALIZED (
         SELECT i.id FROM issues i WHERE i.id = ANY($3::uuid[])
           AND jsonb_typeof(i.content #> '{attrs,mikka,pullRequests}')='array'
           AND EXISTS (SELECT 1 FROM jsonb_array_elements(i.content #> '{attrs,mikka,pullRequests}') e
             WHERE lower(rtrim(e->>'url','/'))=lower(rtrim($1,'/')) AND e->>'state' IS DISTINCT FROM $2)
         ORDER BY i.id FOR UPDATE OF i
       ), saved AS (
         UPDATE issues i SET content=jsonb_set(i.content,'{attrs,mikka,pullRequests}',(
             SELECT jsonb_agg(CASE WHEN lower(rtrim(e->>'url','/'))=lower(rtrim($1,'/')) THEN e || jsonb_build_object('state',$2) ELSE e END ORDER BY n)
             FROM jsonb_array_elements(i.content #> '{attrs,mikka,pullRequests}') WITH ORDINALITY AS list(e,n))),
           revision=i.revision+1,"updatedAt"=now()
         FROM locked WHERE i.id=locked.id
           -- The mirror is a separate autocommitted statement: a newer webhook may have moved a
           -- delivery on since this one's update committed. Recheck under the issue lock that
           -- every delivery of this PR for the task still holds this event's patch, so an older
           -- event cannot paint over a newer event's state.
           AND EXISTS (SELECT 1 FROM run_publications p WHERE p."issueId"=i.id
             AND lower(rtrim(p."pullRequest"->>'url','/'))=lower(rtrim($1,'/')) AND p."pullRequest" @> $4::jsonb)
           AND NOT EXISTS (SELECT 1 FROM run_publications p WHERE p."issueId"=i.id
             AND lower(rtrim(p."pullRequest"->>'url','/'))=lower(rtrim($1,'/')) AND NOT p."pullRequest" @> $4::jsonb)
         RETURNING i.id,i."userId",i.revision,i.title,i.content,i.status,i.priority)
       INSERT INTO issue_versions (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id)
       SELECT gen_random_uuid(),id,"userId",revision,title,content,status,priority,'system','publication-webhook' FROM saved`,
      [key, state, metaIssues, patch],
    )
  }
  try {
    if (lines) await database.query(RECORD_LINE_COUNTS, [key, JSON.stringify(lines), patch])
  } finally {
    // This webhook writer uses autocommitted queries. Even if the optional line-count
    // sync fails, the delivery's title/state is committed and its open view must refresh.
    await Promise.all(tasks.map(task => factoryCommitted(task.id)))
  }
}
