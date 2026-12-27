import type { ThreadQueryable as RunChainQueryable } from './threads/read'
import { threadProfile } from './issue-threads'
import type { SubagentFacts } from './subagent-card'

/**
 * Sub-agents as child runs (#2939, Figma "Chat+右栏" section 22). A child points at the run that dispatched it
 * (agent_runs."parentRunId"). Local admission checks the parent's owner and Workspace before inserting the child.
 * Cards show the frozen Profile name, current icon and color, the run's model and status, and the dispatcher's brief.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The most children one parent thread lists; a crew larger than this is not drawn in one reply. */
const SUBAGENT_LIST_LIMIT = 50
const SUBAGENT_BRIEF_MAX = 280

/** One line: whitespace folded, bounded to the column. Empty is none. */
function normalizeBrief(text: string | null | undefined): string | null {
  const line = text?.replace(/\s+/g, ' ').trim() ?? ''
  return line ? [...line].slice(0, SUBAGENT_BRIEF_MAX).join('') : null
}

/**
 * The card facts of a run, as SQL over alias `r`: the custom Profile's frozen name with its current mark, the observed
 * (else dispatched) model, and the brief, as `[profile, model, brief]` with the profile as `[profileId, name, roles,
 * description, icon, color]`. Callers select it only for runs the reader owns. Every cited run in a Bot's chat sends
 * this text, so it stays short: positions instead of keys and one lookup of the Profile's mark (the citation read's
 * frozen wire budget, tests/read-cache-detail-egress.db.test.ts).
 */
export const SUBAGENT_FACTS_SQL = (r: string) => `jsonb_build_array((SELECT jsonb_build_array(a->'profileId',a->'name',\
a#>'{definition,roles}',a#>'{definition,description}',f.icon,f.color) FROM (SELECT ${r}."agentDefinition"->'agentProfile' a) x \
LEFT JOIN factory_agent_profiles f ON f.id::text=a->>'profileId' AND f."ownerId"=${r}."userId" WHERE a IS NOT NULL),\
coalesce(${r}."observedModel",${r}."agentDefinition"->>'model'),${r}.brief)`

/** The projected facts as the card reads them: a Default or malformed Profile is none. */
export function subagentFacts(value: unknown): SubagentFacts {
  const [stored, model, brief] = Array.isArray(value) ? value as unknown[] : []
  const [profileId, name, roles, description, icon, color] = Array.isArray(stored) ? stored as unknown[] : []
  const profile = Array.isArray(stored) ? threadProfile({ profileId, name, roles, description, icon, color }) : null
  return {
    profile: profile ? { name: profile.name, icon: profile.icon, color: profile.color } : null,
    model: typeof model === 'string' && model.trim() ? model : null,
    brief: normalizeBrief(typeof brief === 'string' ? brief : null),
  }
}

/** A dispatch's own one-line brief, on a run of the owner's that has none yet (a Bot's chat dispatch has no parent run). */
export async function recordDispatchBrief(q: RunChainQueryable, ownerId: string, runId: string, text: string | null | undefined): Promise<boolean> {
  const brief = normalizeBrief(text)
  if (!brief || !UUID.test(runId)) return false
  const { rows } = await q.query('UPDATE agent_runs SET brief=$3 WHERE id=$1 AND "userId"=$2 AND brief IS NULL RETURNING id', [runId, ownerId, brief])
  return rows.length > 0
}

export type SubagentRun = {
  /** The child thread's root run: opening it opens the sub-agent's thread. */
  id: string
  /** Its newest run, whose state the card shows. */
  latestRunId: string
  issueId: string | null
  /** The child thread's own short title, once it has one: the card's line when no brief was written. */
  title: string | null
  harness: string
  status: string
  outcome: string | null
  stopReason: string | null
  createdAt: string
  finishedAt: string | null
  subagent: SubagentFacts
}

/**
 * The sub-agents a run dispatched, oldest first, each at the state of its own thread's newest run. Each run of a thread
 * shows its own under its reply. Owner-only: another member, another Workspace, a foreign or unknown run reads null.
 */
export async function readSubagentRuns(q: RunChainQueryable, input: { ownerId: string; workspaceId: string; runId: string }): Promise<SubagentRun[] | null> {
  if (!UUID.test(input.runId) || !UUID.test(input.workspaceId)) return null
  const { rows: [parent] } = await q.query('SELECT "workspaceId" FROM agent_runs WHERE id=$1 AND "userId"=$2', [input.runId, input.ownerId])
  if (!parent || parent.workspaceId !== input.workspaceId) return null
  const { rows } = await q.query(`
    SELECT c.id, latest.id AS "latestRunId", c."issueId", c.title, coalesce(a.harness, latest."agentDefinition"->>'harness', '') AS harness,
      latest.status, latest.outcome, latest."stopReason", c."createdAt", latest."finishedAt", ${SUBAGENT_FACTS_SQL('latest')} AS facts, c.brief AS "rootBrief"
    FROM agent_runs c
    CROSS JOIN LATERAL (
      SELECT r.* FROM agent_runs r
      WHERE r.thread_id=c.thread_id AND r."userId"=c."userId" AND r."workspaceId"=c."workspaceId"
        AND r."issueId" IS NOT DISTINCT FROM c."issueId"
      ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
    ) latest
    LEFT JOIN agents a ON a.id=latest."agentId"
    WHERE c."parentRunId"=$1 AND c."userId"=$2 AND c."workspaceId"=$3 AND c."deletedAt" IS NULL
    ORDER BY c."createdAt", c.id LIMIT $4`,
  [input.runId, input.ownerId, input.workspaceId, SUBAGENT_LIST_LIMIT])
  return rows.map(row => {
    const facts = subagentFacts(row.facts)
    return {
      id: String(row.id), latestRunId: String(row.latestRunId), issueId: (row.issueId as string | null) ?? null, title: (row.title as string | null) ?? null, harness: String(row.harness),
      status: String(row.status), outcome: (row.outcome as string | null) ?? null, stopReason: (row.stopReason as string | null) ?? null,
      createdAt: new Date(row.createdAt as string | Date).toISOString(),
      finishedAt: row.finishedAt ? new Date(row.finishedAt as string | Date).toISOString() : null,
      // The brief belongs to the dispatch: a continuation keeps the line its first run was handed.
      subagent: { ...facts, brief: normalizeBrief(row.rootBrief as string | null) ?? facts.brief },
    }
  })
}
