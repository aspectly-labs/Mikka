import type { PoolClient } from 'pg'
import type { FactoryTask } from './approval-dependencies'
import { factoryOutcome, factoryOutcomeAllowsGitHubWrite } from './contract'

export type MergeTarget = { sha: string; url: string; repo: string; number: number }

export const PULL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i;

/** `owner/repo` from a candidate's repository, given as a name or a GitHub URL. */
const repoName = (repository: string) =>
  repository.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase();

/** The current candidate's PR, from the run that produced it. Returns a refusal code instead of throwing for control flow. */
export async function resolveCandidatePull(tx: PoolClient, task: FactoryTask): Promise<{ ok: true; pull: MergeTarget } | { ok: false; code: string }> {
  if (!factoryOutcomeAllowsGitHubWrite(factoryOutcome(task))) return { ok: false, code: "factoryTransition" };
  const { rows: [row] } = await tx.query<{ sha: string; repository: string; url: string | null; skill: boolean }>(
    `SELECT c.sha,c.repository,p."pullRequest"->>'url' AS url,
            EXISTS (SELECT 1 FROM improvement_skill_candidates s WHERE s."factoryTaskId"=c."taskId" AND s."candidateId"=c.id AND s."userId"=$3) AS skill
       FROM factory_candidates c LEFT JOIN run_publications p ON p."runId"=c."runId" AND p."userId"=$3
      WHERE c.id=$1 AND c."taskId"=$2 AND c.kind='repository'`,
    [task.candidateId, task.id, task.userId],
  );
  if (!row) return { ok: false, code: "factoryTransition" };
  if (row.skill) return { ok: false, code: "factoryAcceptanceIsSkill" };
  const match = row.url ? PULL.exec(row.url) : null;
  if (!match) return { ok: false, code: "factoryPullRequestMissing" };
  if (match[1].toLowerCase() !== repoName(row.repository)) return { ok: false, code: "factoryEvidenceMismatch" };
  return { ok: true, pull: { sha: row.sha, url: row.url!, repo: match[1], number: Number(match[2]) } };
}

// Callers hold the same task lock used to reserve a merge. A provider write
// can be in flight after the request returns or after the browser reconnects.
export async function currentMerge(tx: PoolClient, task: FactoryTask): Promise<'merging' | 'merged' | undefined> {
  const { rows: [receipt] } = await tx.query<{ status: 'merging' | 'merged' }>(
    `SELECT status FROM factory_merges WHERE "taskId"=$1 AND "candidateId"=$2 AND "userId"=$3 AND status IN ('merging','merged')`,
    [task.id, task.candidateId, task.userId],
  )
  return receipt?.status
}

export async function candidateMergeTarget(tx: PoolClient, task: FactoryTask) {
  const result = await resolveCandidatePull(tx, task)
  if (!result.ok) return null
  const status = await currentMerge(tx, task)
  if (status === 'merged') return null
  const { url, sha } = result.pull
  return { url, sha, status: status ?? 'ready' as const }
}
