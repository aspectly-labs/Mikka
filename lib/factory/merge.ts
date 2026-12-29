import { connectForCommitEffects } from '../db/commit-effects'
import { randomUUID } from "node:crypto";
import { factoryChanged, factoryCommitted } from '../live/factory';
import { issueListChanged } from '../live/lists';
import { documentChanged } from '../live/panels';
import { issueRelationsChanged } from '../live/issue-detail';
import { userActor } from '../activity-actor';
import { advanceIssueStatus } from '../task-status-advance';
import { reviewSessionsRevoked } from '../coding-workspace/review-sessions';
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { bindingSchema, FactoryError, type FactoryActor, type FactoryBinding } from "./approval-contract";
import type { FactoryApprovalStore, FactoryAuthorize, FactoryTask } from "./approval-dependencies";
import { factoryBinding, factoryOutcome, factoryOutcomeAllowsGitHubWrite } from "./contract";
import { approvalEvidence, blockFactoryApprovalWithoutEvidence, digest } from "./evidence";
import { requestBudgetSignal, type RequestBudget } from '../request-budget';

// #528: acceptance is the person's own merge of the candidate PR (Warp
// Factories). The person's GitHub App user-to-server token makes the call, so
// GitHub's branch protection, required checks and repository permissions
// decide; Mikka never merges with an app, installation or agent identity.

const MERGE_REFUSALS = [
  "githubMergeAuthorizationRequired", "githubMergeForbidden", "githubMergeBlocked",
  "githubMergeConflict", "githubMergeHeadMoved", "githubMergeClosed", "githubUnavailable",
] as const;
export type MergeRefusal = (typeof MERGE_REFUSALS)[number];

/** A merge GitHub refused (or could not be asked for). The task keeps waiting for acceptance. */
export class FactoryMergeRefused extends Error {
  constructor(readonly code: MergeRefusal, readonly pullRequestUrl: string | null, options?: ErrorOptions) { super(code, options); }
}

type MergeMethod = "merge" | "squash" | "rebase";
export interface GitHubPullRequestView {
  state: "open" | "closed"; merged: boolean; headSha: string; mergeableState: string | null; mergeCommitSha: string | null;
}
/** GitHub, as the accepting person. Tests pass a fixture; production uses githubMergeApi. */
export interface GitHubMergePort {
  pullRequest(token: string, repo: string, number: number): Promise<GitHubPullRequestView>;
  mergeMethods(token: string, repo: string): Promise<MergeMethod[]>;
  /** `sha` binds the merge to the candidate commit: GitHub refuses it if the head moved. */
  merge(token: string, repo: string, number: number, input: { sha: string; method: MergeMethod }):
    Promise<{ merged: true; mergeCommitSha: string | null } | { merged: false; status: number }>;
}

const decisionRequest = z.object({ binding: bindingSchema, eventId: z.uuid() }).strict();

const PULL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i;
const STALE_MERGING_MS = 60_000;
/** `owner/repo` from a candidate's repository, given as a name or a GitHub URL. */
const repoName = (repository: string) =>
  repository.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase();

function fail(code: string): never { throw new FactoryError(code); }
/** Gate check for approval and publish: the named merge is this task's merged candidate. */
export async function mergedFor(tx: PoolClient, task: FactoryTask, mergeId: unknown) {
  if (typeof mergeId !== "string" || !z.uuid().safeParse(mergeId).success) return false;
  const { rows } = await tx.query(
    `SELECT 1 FROM factory_merges WHERE id=$1 AND "taskId"=$2 AND "candidateId"=$3 AND status='merged'`,
    [mergeId, task.id, task.candidateId],
  );
  return rows.length > 0;
}

/** A real browser-session acceptance of a report or no-repository deliverable. */
export async function acceptedDeliverableFor(tx: PoolClient, task: FactoryTask, acceptanceId: unknown) {
  if (typeof acceptanceId !== 'string' || !z.uuid().safeParse(acceptanceId).success) return false;
  const { rowCount } = await tx.query(`SELECT 1 FROM factory_deliverable_acceptances a JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
    WHERE a.id=$1 AND a."taskId"=$2 AND a."candidateId"=$3 AND a."userId"=$4 AND c.kind IN ('report','deliverable')`, [acceptanceId, task.id, task.candidateId, task.userId]);
  return rowCount === 1;
}

/** Real GitHub REST calls with the person's token. */
export function githubMergeApi(fetcher: typeof fetch = fetch, budget?: RequestBudget): GitHubMergePort {
  async function call(token: string, method: "GET" | "PUT", path: string, body?: unknown) {
    let response: Response;
    try {
      response = await fetcher(`https://api.github.com${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28", "user-agent": "Mikka",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store", redirect: "error",
        signal: budget ? requestBudgetSignal(budget, 15_000) : AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new FactoryMergeRefused("githubUnavailable", null, { cause: error });
    }
    const raw = await response.json().catch(() => {
      // boundary-fallback: GitHub error or gateway responses may return non-JSON or empty bodies; callers inspect HTTP status
      return null;
    });
    return { status: response.status, data: raw as Record<string, unknown> | null };
  }
  const refusedRead = (status: number): never => {
    if (status === 401) throw new FactoryMergeRefused("githubMergeAuthorizationRequired", null);
    if (status === 403 || status === 404) throw new FactoryMergeRefused("githubMergeForbidden", null);
    throw new FactoryMergeRefused("githubUnavailable", null);
  };
  return {
    async pullRequest(token, repo, number) {
      const { status, data } = await call(token, "GET", `/repos/${repo}/pulls/${number}`);
      if (status !== 200 || !data) return refusedRead(status);
      const head = data.head as { sha?: unknown } | undefined;
      if ((data.state !== "open" && data.state !== "closed") || typeof head?.sha !== "string")
        throw new FactoryMergeRefused("githubUnavailable", null);
      return {
        state: data.state, merged: data.merged === true, headSha: head.sha,
        mergeableState: typeof data.mergeable_state === "string" ? data.mergeable_state : null,
        mergeCommitSha: typeof data.merge_commit_sha === "string" ? data.merge_commit_sha : null,
      };
    },
    async mergeMethods(token, repo) {
      const { status, data } = await call(token, "GET", `/repos/${repo}`);
      if (status !== 200 || !data) return refusedRead(status);
      const methods: MergeMethod[] = [];
      if (data.allow_merge_commit !== false) methods.push("merge");
      if (data.allow_squash_merge !== false) methods.push("squash");
      if (data.allow_rebase_merge !== false) methods.push("rebase");
      return methods;
    },
    async merge(token, repo, number, input) {
      const { status, data } = await call(token, "PUT", `/repos/${repo}/pulls/${number}/merge`, { sha: input.sha, merge_method: input.method });
      if (status === 200 && data?.merged === true)
        return { merged: true, mergeCommitSha: typeof data.sha === "string" ? data.sha : null };
      return { merged: false, status };
    },
  };
}

/** GitHub's refusal of PUT /merge, as a stable code. */
export function refusalFor(status: number, mergeableState: string | null): MergeRefusal {
  if (status === 401) return "githubMergeAuthorizationRequired";
  if (status === 403 || status === 404) return "githubMergeForbidden";
  if (status === 409) return "githubMergeHeadMoved";
  if (status === 405 || status === 422) return mergeableState === "dirty" ? "githubMergeConflict" : "githubMergeBlocked";
  return "githubUnavailable";
}

type DeliveryAcceptance = { status: 'accepted'; acceptanceId: string; binding: FactoryBinding };
export type MergeResult =
  | { status: "merged"; mergeId: string; pullRequestUrl: string; binding: FactoryBinding }
  | { status: "merging"; mergeId: string; pullRequestUrl: string };

type MergeTarget = { sha: string; url: string; repo: string; number: number };
/** Optional trusted host composition, never accepted from request JSON. The
 * durable Factory claim still commits before PUT, and its existing receipt
 * remains the only merge state machine. */
export type FactoryMergeBoundary = {
  claim: <T>(work: (tx: PoolClient) => Promise<T>) => Promise<T>;
  beforeInsert: (tx: PoolClient, task: FactoryTask, pull: MergeTarget) => Promise<void>;
  existing: (tx: PoolClient, row: Record<string, any>) => Promise<void>;
  effect: (mergeId: string, pull: MergeTarget, invoke: () => ReturnType<GitHubMergePort['merge']>) => ReturnType<GitHubMergePort['merge']>;
  /** A negative provider read cannot prove a previous PUT never arrived. */
  preserveUnknown: true;
};

/** The current candidate's PR, from the run that produced it. Returns a refusal code instead of throwing for control flow. */
async function resolveCandidatePull(tx: PoolClient, task: FactoryTask): Promise<{ ok: true; pull: MergeTarget } | { ok: false; code: string }> {
  if (!factoryOutcomeAllowsGitHubWrite(factoryOutcome(task))) return { ok: false, code: "factoryTransition" };
  const { rows: [row] } = await tx.query<{ sha: string; repository: string; url: string | null; skill: boolean }>(
    `SELECT c.sha,c.repository,p."pullRequest"->>'url' AS url,
            EXISTS (SELECT 1 FROM improvement_skill_candidates s WHERE s."factoryTaskId"=c."taskId" AND s."candidateId"=c.id AND s."userId"=$3) AS skill
       FROM factory_candidates c LEFT JOIN run_publications p ON p."runId"=c."runId" AND p."userId"=$3
      WHERE c.id=$1 AND c."taskId"=$2`,
    [task.candidateId, task.id, task.userId],
  );
  if (!row) return { ok: false, code: "factoryTransition" };
  if (row.skill) return { ok: false, code: "factoryAcceptanceIsSkill" };
  const match = row.url ? PULL.exec(row.url) : null;
  if (!match) return { ok: false, code: "factoryPullRequestMissing" };
  if (match[1].toLowerCase() !== repoName(row.repository)) return { ok: false, code: "factoryEvidenceMismatch" };
  return { ok: true, pull: { sha: row.sha, url: row.url!, repo: match[1], number: Number(match[2]) } };
}

/** Human acceptance completes the reviewed issue in the same commit as its receipt.
 * A stale acceptance cannot close later work, or undo a person's status change. */
async function completeDeliverableIssue(tx: PoolClient, task: FactoryTask, actor: FactoryActor) {
  // Routing locks the issue FOR SHARE. After it yields, recheck the current
  // candidate and successors using a fresh snapshot before advancing status.
  await tx.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [task.issueId]);
  const { rows: [accepted] } = await tx.query<{ createdAt: Date }>(`
    SELECT a."createdAt" FROM factory_tasks a
    WHERE a.id=$1 AND a."userId"=$2 AND a."issueId"=$3 AND a."candidateId"=$4
      AND a.stage='approval' AND a.status='passed'
      AND NOT EXISTS (SELECT 1 FROM factory_tasks newer WHERE newer."issueId"=a."issueId"
        AND (newer."createdAt",newer.id)>(a."createdAt",a.id))
      AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r."issueId"=a."issueId"
        AND r.status IN ('queued','preparing','running','finishing','paused','waiting_input'))`,
  [task.id, task.userId, task.issueId, task.candidateId]);
  if (accepted) await completeFactoryIssue(tx, task, accepted.createdAt, actor);
}

export async function completeFactoryIssue(tx: PoolClient, task: FactoryTask, since: Date, actor?: FactoryActor) {
  if (await advanceIssueStatus(tx, { issueId: task.issueId, to: 'done', since,
    source: 'factory-acceptance', actor: actor && userActor(actor.userId) })) {
    reviewSessionsRevoked(tx, { taskId: task.issueId }, 'task_changed');
    await issueListChanged(tx, task.issueId);
    await documentChanged(tx, task.issueId);
    await issueRelationsChanged(tx, [task.issueId]);
  }
}

/** Approval passes, then publish passes: the task is complete. Both gates check the merged row. */
async function finalizeMergedTask(tx: PoolClient, store: FactoryApprovalStore, task: FactoryTask, mergeId: string) {
  if (task.stage !== "approval" || !["pending", "waiting"].includes(task.status)) return task;
  const current = await approvalEvidence(tx, task);
  const reason = "The person merged the candidate pull request";
  let result = await store.apply(task.userId, factoryBinding(task), randomUUID(),
    { action: "finish", status: "passed", reason, evidence: current.evidence, output: { mergeId } }, tx);
  result = await store.apply(task.userId, factoryBinding(result.task), randomUUID(),
    { action: "advance", stage: "publish", reason }, tx);
  result = await store.apply(task.userId, factoryBinding(result.task), randomUUID(),
    { action: "finish", status: "passed", reason, evidence: current.evidence, output: { mergeId } }, tx);
  return result.task;
}

export function createFactoryMerges(pool: Pool, authorize: FactoryAuthorize, store: FactoryApprovalStore, github: GitHubMergePort) {
  async function transaction<T>(fn: (tx: PoolClient) => Promise<T>) {
    const tx = await connectForCommitEffects(pool);
    try {
      await tx.query("BEGIN");
      const result = await fn(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally { tx.release(); }
  }

  /** Records GitHub's answer for a merge this request started, completing the task on success. */
  async function settle(
    actor: FactoryActor, mergeId: string,
    outcome: { merged: true; headSha: string | null; mergeCommitSha: string | null } | { merged: false; code: MergeRefusal },
    pullRequestUrl: string,
  ): Promise<MergeResult> {
    if (!outcome.merged) {
      const updated = await pool.query(
        `UPDATE factory_merges SET status='failed',code=$2,"finishedAt"=clock_timestamp() WHERE id=$1 AND status='merging' RETURNING "taskId"`,
        [mergeId, outcome.code],
      );
      if (updated.rows?.[0]?.taskId) await factoryCommitted(updated.rows[0].taskId);
      throw new FactoryMergeRefused(outcome.code, pullRequestUrl);
    }
    return transaction(async (tx) => {
      const { rows: [row] } = await tx.query(`SELECT "taskId" FROM factory_merges WHERE id=$1`, [mergeId]);
      const task = await store.lockTask(tx, actor.userId, row.taskId);
      await tx.query(
        `UPDATE factory_merges SET status='merged',"headSha"=$2,"mergeCommitSha"=$3,"finishedAt"=clock_timestamp() WHERE id=$1 AND status='merging'`,
        [mergeId, outcome.headSha, outcome.mergeCommitSha],
      );
      // The candidate card's PR reads merged at once, not only after the webhook. The task's
      // metadata copy is the single source the badge/status/task page read (#1863).
      await tx.query(`UPDATE run_publications SET "pullRequest"=jsonb_set("pullRequest",'{state}','"merged"') WHERE lower("pullRequest"->>'url')=lower($1)`, [pullRequestUrl]);
      await tx.query(
        `WITH saved AS (
           UPDATE issues i SET content=jsonb_set(i.content,'{attrs,mikka,pullRequests}',(
               SELECT jsonb_agg(CASE WHEN lower(rtrim(e->>'url','/'))=lower(rtrim($1,'/')) THEN e || '{"state":"merged"}'::jsonb ELSE e END ORDER BY n)
               FROM jsonb_array_elements(i.content #> '{attrs,mikka,pullRequests}') WITH ORDINALITY AS list(e,n))),
             revision=i.revision+1,"updatedAt"=now()
           WHERE i.id=$2 AND jsonb_typeof(i.content #> '{attrs,mikka,pullRequests}')='array'
             AND EXISTS (SELECT 1 FROM jsonb_array_elements(i.content #> '{attrs,mikka,pullRequests}') e WHERE lower(rtrim(e->>'url','/'))=lower(rtrim($1,'/')))
           RETURNING i.id,i."userId",i.revision,i.title,i.content,i.status,i.priority)
         INSERT INTO issue_versions (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id)
         SELECT gen_random_uuid(),id,"userId",revision,title,content,status,priority,'system','factory-merge' FROM saved`,
        [pullRequestUrl, task.issueId],
      );
      await factoryChanged(tx, task);
      const done = await finalizeMergedTask(tx, store, task, mergeId);
      return { status: "merged", mergeId, pullRequestUrl, binding: factoryBinding(done) };
    });
  }

  /** Re-read an uncertain merge from GitHub; keep `merging` if the readback itself fails or is non-terminal under preserveUnknown. */
  async function readBackUncertainMerge(
    actor: FactoryActor, mergeId: string, pullRequestUrl: string, token: string, repo: string, number: number, preserveUnknown: boolean,
  ): Promise<MergeResult> {
    let view: GitHubPullRequestView;
    try { view = await github.pullRequest(token, repo, number); }
    catch {
      // boundary-fallback: GitHub pull-request readback may fail on network/5xx/rate-limit while merge outcome is uncertain; keep merging state
      return { status: "merging", mergeId, pullRequestUrl };
    }
    if (view.merged) return settle(actor, mergeId, { merged: true, headSha: view.headSha, mergeCommitSha: view.mergeCommitSha }, pullRequestUrl);
    if (preserveUnknown) return { status: "merging", mergeId, pullRequestUrl };
    return settle(actor, mergeId, { merged: false, code: "githubUnavailable" }, pullRequestUrl);
  }

  function decision(actor: FactoryActor, input: unknown) {
    const parsed = decisionRequest.safeParse(input);
    if (!parsed.success) fail("factoryInvalid");
    if (!actor?.userId || !actor.sessionId) fail("factoryHumanRequired");
    return parsed.data;
  }

  async function lockDecision(tx: PoolClient, actor: FactoryActor, binding: FactoryBinding, operation: 'accept' | 'merge') {
    // Serialize with new requests before touching either receipt ledger.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([actor.userId, binding.issueId])]);
    const task = await store.lockTask(tx, actor.userId, binding.taskId);
    if (!task || !(await authorize(actor.userId, task.issueId, tx))) fail("factoryNotFound");
    const { rows: live } = await tx.query(`SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE`, [actor.sessionId, actor.userId]);
    if (!live.length) fail("factoryHumanRequired");
    if (task.issueId !== binding.issueId || task.candidateId !== binding.candidateId) fail("factoryStale");
    const { rows: [candidate] } = await tx.query('SELECT kind FROM factory_candidates WHERE id=$1 AND "taskId"=$2 FOR SHARE', [task.candidateId, task.id]);
    if (operation === 'accept' ? !['report', 'deliverable'].includes(candidate?.kind) : candidate?.kind !== 'repository')
      fail("factoryTransition");
    return task;
  }

  function approvalRefusal(tx: PoolClient, task: FactoryTask, req: z.infer<typeof decisionRequest>) {
    if (digest(factoryBinding(task)) !== digest(req.binding)) fail("factoryStale");
    if (task.stage !== "approval" || !["pending", "waiting"].includes(task.status)) fail("factoryTransition");
    return blockFactoryApprovalWithoutEvidence(tx, task, store, req.eventId);
  }

  return {
    /** Acceptance records the owner's decision locally. It cannot call GitHub. */
    async accept(actor: FactoryActor, input: unknown): Promise<DeliveryAcceptance> {
      const req = decision(actor, input);
      const result = await transaction(async (tx) => {
        const task = await lockDecision(tx, actor, req.binding, 'accept');
        const { rows: [prior] } = await tx.query('SELECT id FROM factory_deliverable_acceptances WHERE "taskId"=$1 AND "candidateId"=$2 AND "userId"=$3 AND "eventId"=$4', [task.id, task.candidateId, actor.userId, req.eventId]);
        if (prior) return { acceptanceId: prior.id as string, task };
        const refusal = await approvalRefusal(tx, task, req);
        if (refusal) return refusal;
        const evidence = await approvalEvidence(tx, task);
        const acceptanceId = randomUUID();
        await tx.query('INSERT INTO factory_deliverable_acceptances (id,"taskId","candidateId","userId","sessionId","eventId") VALUES ($1,$2,$3,$4,$5,$6)', [acceptanceId, task.id, task.candidateId, actor.userId, actor.sessionId, req.eventId]);
        const accepted = await store.apply(actor.userId, factoryBinding(task), req.eventId, {
          action: 'finish', status: 'passed', reason: 'The person accepted the delivery', evidence: evidence.evidence,
          output: { deliverableAcceptanceId: acceptanceId },
        }, tx);
        await completeDeliverableIssue(tx, accepted.task, actor);
        return { acceptanceId, task: accepted.task };
      });
      if (result instanceof FactoryError) throw result;
      return { status: 'accepted', acceptanceId: result.acceptanceId, binding: factoryBinding(result.task) };
    },

    async merge(actor: FactoryActor, input: unknown, token: string | null | (() => Promise<string | null>), boundary?: FactoryMergeBoundary): Promise<MergeResult> {
      const req = decision(actor, input);
      let credential = typeof token === 'string' ? token : null;
      const claim = await (boundary?.claim ?? transaction)(async (tx) => {
        const task = await lockDecision(tx, actor, req.binding, 'merge');
        const { rows: [replay] } = await tx.query(`SELECT * FROM factory_merges WHERE "taskId"=$1 AND "eventId"=$2`, [task.id, req.eventId]);
        if (replay) {
          if (replay.userId !== actor.userId) fail("factoryReplayMismatch");
          await boundary?.existing(tx, replay);
          if (replay.candidateId !== task.candidateId) fail("factoryReplayMismatch");
          if (replay.status === "failed") throw new FactoryMergeRefused(replay.code, replay.pullRequestUrl);
          return { existing: replay, task };
        }
        if (["cancelled", "revoked"].includes(task.status)) fail("factoryStopped");
        // A double click, or a merge already in flight or done: never a second merge call.
        const { rows: [active] } = await tx.query(`SELECT * FROM factory_merges WHERE "taskId"=$1 AND "candidateId"=$2 AND status IN ('merging','merged') FOR UPDATE`, [task.id, task.candidateId]);
        if (active) { await boundary?.existing(tx, active); return { existing: active, task }; }
        const refusal = await approvalRefusal(tx, task, req);
        if (refusal) return refusal;
        const resolved = await resolveCandidatePull(tx, task);
        if (!resolved.ok) fail(resolved.code);
        const pull = resolved.pull;
        if (!credential && typeof token === 'function') credential = await token();
        if (!credential) throw new FactoryMergeRefused("githubMergeAuthorizationRequired", pull.url);
        await boundary?.beforeInsert(tx, task, pull);
        const id = randomUUID();
        await tx.query(`INSERT INTO factory_merges (id,"taskId","candidateId","userId","eventId","pullRequestUrl",sha,status,source) VALUES ($1,$2,$3,$4,$5,$6,$7,'merging','mikka')`, [id, task.id, task.candidateId, actor.userId, req.eventId, pull.url, pull.sha]);
        await factoryChanged(tx, task);
        return { id, pull };
      });

      if (claim instanceof FactoryError) throw claim;
      if ("existing" in claim) {
        const row = claim.existing;
        if (row.status === "merged") return { status: "merged", mergeId: row.id, pullRequestUrl: row.pullRequestUrl, binding: factoryBinding(claim.task!) };
        // Another request is merging. Only a stale claim is re-read from GitHub, and never merged again.
        const replayToken = typeof token === "function" ? await token() : token;
        if (!replayToken || Date.now() - new Date(row.createdAt).getTime() < STALE_MERGING_MS)
          return { status: "merging", mergeId: row.id, pullRequestUrl: row.pullRequestUrl };
        const match = PULL.exec(row.pullRequestUrl)!;
        return readBackUncertainMerge(actor, row.id, row.pullRequestUrl, replayToken, match[1], Number(match[2]), Boolean(boundary?.preserveUnknown));
      }

      const { id, pull } = claim;
      let view: GitHubPullRequestView;
      try { view = await github.pullRequest(credential!, pull.repo, pull.number); }
      catch (error) { return settle(actor, id, { merged: false, code: error instanceof FactoryMergeRefused ? error.code : "githubUnavailable" }, pull.url); }
      if (view.merged) return settle(actor, id, { merged: true, headSha: view.headSha, mergeCommitSha: view.mergeCommitSha }, pull.url);
      if (view.state === "closed") return settle(actor, id, { merged: false, code: "githubMergeClosed" }, pull.url);
      if (view.headSha !== pull.sha) return settle(actor, id, { merged: false, code: "githubMergeHeadMoved" }, pull.url);
      if (view.mergeableState === "dirty") return settle(actor, id, { merged: false, code: "githubMergeConflict" }, pull.url);
      let result: Awaited<ReturnType<GitHubMergePort["merge"]>>;
      let invoked = false;
      try {
        const methods = await github.mergeMethods(credential!, pull.repo);
        if (!methods.length) return settle(actor, id, { merged: false, code: "githubMergeBlocked" }, pull.url);
        const invoke = () => { invoked = true; return github.merge(credential!, pull.repo, pull.number, { sha: pull.sha, method: methods[0] }); };
        result = boundary ? await boundary.effect(id, pull, invoke) : await invoke();
      } catch (error) {
        if (boundary && !invoked) return settle(actor, id, { merged: false, code: error instanceof FactoryMergeRefused ? error.code : 'githubUnavailable' }, pull.url);
        if (!boundary && error instanceof FactoryMergeRefused && error.code !== "githubUnavailable")
          return settle(actor, id, { merged: false, code: error.code }, pull.url);
        // The outcome is unknown: read it back rather than guess.
        return readBackUncertainMerge(actor, id, pull.url, credential!, pull.repo, pull.number, Boolean(boundary?.preserveUnknown));
      }
      if (result.merged) return settle(actor, id, { merged: true, headSha: pull.sha, mergeCommitSha: result.mergeCommitSha }, pull.url);
      if (boundary?.preserveUnknown && (result.status < 400 || result.status >= 500 || result.status === 408))
        return readBackUncertainMerge(actor, id, pull.url, credential!, pull.repo, pull.number, true);
      return settle(actor, id, { merged: false, code: refusalFor(result.status, view.mergeableState) }, pull.url);
    },

    /** Record a verified merge and reconcile any explicit accept-and-merge request. */
    async pullRequestMerged(input: { url: string; headSha: string | null; mergeCommitSha: string | null }) {
      if (!PULL.test(input.url)) return { completed: 0 };
      // One statement: marks the deliveries merged (only those not yet marked) and reads the tasks waiting on the PR.
      const { rows: waiting } = await pool.query<{ id: string; userId: string }>(
        `WITH delivered AS (
           SELECT "runId","userId" FROM run_publications WHERE lower("pullRequest"->>'url')=lower($1)
         ), marked AS (
           UPDATE run_publications SET "pullRequest"=jsonb_set("pullRequest",'{state}','"merged"')
            WHERE lower("pullRequest"->>'url')=lower($1) AND "pullRequest"->>'state' IS DISTINCT FROM 'merged'
         )
         SELECT t.id,t."userId" FROM factory_tasks t
           JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
           JOIN delivered p ON p."runId"=c."runId" AND p."userId"=t."userId"
          WHERE t.stage='approval' AND t.status IN ('pending','waiting')`,
        [input.url],
      );
      let completed = 0;
      for (const { id, userId } of waiting) {
        await transaction(async (tx) => {
          const task = await store.lockTask(tx, userId, id);
          if (!task || task.stage !== "approval" || !["pending", "waiting"].includes(task.status)) return;
          const resolved = await resolveCandidatePull(tx, task);
          if (!resolved.ok || resolved.pull.url.toLowerCase() !== input.url.toLowerCase()) return;
          const pull = resolved.pull;
          const { rows: [active] } = await tx.query(`SELECT id,status FROM factory_merges WHERE "taskId"=$1 AND "candidateId"=$2 AND status IN ('merging','merged') FOR UPDATE`, [task.id, task.candidateId]);
          let mergeId = active?.id as string | undefined;
          if (active?.status === "merging")
            await tx.query(`UPDATE factory_merges SET status='merged',"headSha"=$2,"mergeCommitSha"=$3,"finishedAt"=clock_timestamp() WHERE id=$1`, [mergeId, input.headSha, input.mergeCommitSha]);
          if (!mergeId) {
            mergeId = randomUUID();
            // Merged on GitHub. headSha records what was merged, which may differ from the reviewed candidate.
            await tx.query(
              `INSERT INTO factory_merges (id,"taskId","candidateId","userId","eventId","pullRequestUrl",sha,status,source,"headSha","mergeCommitSha","finishedAt")
               VALUES ($1,$2,$3,$4,$5,$6,$7,'merged','github',$8,$9,clock_timestamp())`,
              [mergeId, task.id, task.candidateId, task.userId, randomUUID(), pull.url, pull.sha, input.headSha, input.mergeCommitSha],
            );
          }
          if (!active || active.status === 'merging') { await factoryChanged(tx, task); completed++; }
          if (active?.status === 'merging') await finalizeMergedTask(tx, store, task, mergeId);
        });
      }
      return { completed };
    },
  };
}
