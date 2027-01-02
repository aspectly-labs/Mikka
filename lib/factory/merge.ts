import { withFactoryTransaction } from './transaction'
import { createAcceptance } from './acceptance'
import { randomUUID } from "node:crypto";
import { factoryChanged } from '../live/factory';
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { FactoryError, type FactoryActor, type FactoryBinding } from "./approval-contract";
import type { FactoryApprovalStore, FactoryAuthorize, FactoryTask } from "./approval-dependencies";
import { factoryBinding } from "./contract";
import { PULL, resolveCandidatePull, type MergeTarget } from "./candidate-pull";
import { approvalEvidence } from "./evidence";
import { requestBudgetSignal, type RequestBudget } from '../request-budget';
import { readJsonBodyResult } from '@/lib/primitives/http-body';
import { safeErrorSummary } from '@/lib/primitives/cleanup';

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

const STALE_MERGING_MS = 60_000;
function fail(code: string): never { throw new FactoryError(code); }
/** Gate check for approval and publish: the named merge is this task's merged candidate. */
export async function mergedFor(tx: PoolClient, task: FactoryTask, mergeId: unknown) {
  if (typeof mergeId !== "string" || !z.uuid().safeParse(mergeId).success) return false;
  const { rows } = await tx.query(
    `SELECT 1 FROM factory_merges m JOIN factory_candidates c ON c."taskId"=m."taskId" AND c.id=m."candidateId"
      WHERE m.id=$1 AND m."taskId"=$2 AND m."candidateId"=$3 AND m."userId"=$4
        AND m.status='merged' AND m.source='mikka' AND c.kind='repository' AND m.sha=c.sha AND m."headSha"=c.sha`,
    [mergeId, task.id, task.candidateId, task.userId],
  );
  return rows.length > 0;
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
    const parsed = await readJsonBodyResult(response);
    return { status: response.status, data: (parsed.ok ? parsed.value : null) as Record<string, unknown> | null };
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

export type MergeResult =
  | { status: "merged"; mergeId: string; pullRequestUrl: string; binding: FactoryBinding }
  | { status: "merging"; mergeId: string; pullRequestUrl: string };

/** Optional trusted host composition, never accepted from request JSON. The
 * durable Factory claim still commits before PUT, and its existing receipt
 * remains the only merge state machine. */
export type FactoryMergeBoundary = {
  claim: <T>(work: (tx: PoolClient) => Promise<T>) => Promise<T>;
  beforeInsert: (tx: PoolClient, task: FactoryTask, pull: MergeTarget) => Promise<void>;
  existing: (tx: PoolClient, row: Record<string, any>) => Promise<void>;
  effect: (mergeId: string, pull: MergeTarget, invoke: () => ReturnType<GitHubMergePort['merge']>) => ReturnType<GitHubMergePort['merge']>;
};

type MergeCredential = string | null | (() => Promise<string | null>);
type MergeObservation = { headSha: string | null; mergeCommitSha: string | null };
type MergeSettlementOutcome =
  | { merged: true; headSha: string | null; mergeCommitSha: string | null }
  | { merged: false; code: MergeRefusal };
type MergeClaimRow = Parameters<typeof replayMerge>[0] & { createdAt: Date };
type MergeContext = {
  pool: Pool;
  store: FactoryApprovalStore;
  github: GitHubMergePort;
  acceptance: ReturnType<typeof createAcceptance>;
};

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

function replayMerge(row: { status: string; code: MergeRefusal; id: string; pullRequestUrl: string; candidateId: string; headSha: string | null; sha: string }, task: FactoryTask): MergeResult {
  if (row.status === 'failed') throw new FactoryMergeRefused(row.code, row.pullRequestUrl);
  if (row.candidateId !== task.candidateId || row.headSha !== row.sha)
    throw new FactoryMergeRefused("githubMergeHeadMoved", row.pullRequestUrl);
  return { status: "merged", mergeId: row.id, pullRequestUrl: row.pullRequestUrl, binding: factoryBinding(task) };
}

/** A webhook can win a race with REST. Only a verified match with the owner's
 * active claim is a human decision. The PR itself can merge on a different head. */
async function observeMerge(tx: PoolClient, task: FactoryTask, id: string, result: MergeObservation) {
  const { rows: [row] } = await tx.query<{ source: string }>(
    `UPDATE factory_merges m SET status='merged',"headSha"=$2,"mergeCommitSha"=$3,"finishedAt"=clock_timestamp(),
      source=CASE WHEN m.sha=$2 AND m."candidateId"=$6 AND EXISTS (
        SELECT 1 FROM factory_candidates c WHERE c.id=m."candidateId" AND c."taskId"=m."taskId" AND c.sha=m.sha AND c.kind='repository'
      ) THEN m.source ELSE 'github' END
     WHERE m.id=$1 AND m."taskId"=$4 AND m."userId"=$5 AND m.status='merging' RETURNING source`,
    [id, result.headSha, result.mergeCommitSha, task.id, task.userId, task.candidateId],
  );
  return row?.source;
}

/** Records GitHub's answer for a merge this request started, completing the task on success. */
async function settleMergeOutcome(
  ctx: MergeContext,
  actor: FactoryActor,
  mergeId: string,
  outcome: MergeSettlementOutcome,
  pullRequestUrl: string,
): Promise<MergeResult> {
  const result = await withFactoryTransaction(ctx.pool, async (tx): Promise<MergeResult | FactoryMergeRefused> => {
    const { rows: [row] } = await tx.query(`SELECT "taskId" FROM factory_merges WHERE id=$1 AND "userId"=$2`, [mergeId, actor.userId]);
    if (!row) fail("factoryNotFound");
    const task = await ctx.store.lockTask(tx, actor.userId, row.taskId);
    if (!task) fail("factoryNotFound");
    const { rows: [receipt] } = await tx.query(`SELECT * FROM factory_merges WHERE id=$1 FOR UPDATE`, [mergeId]);
    if (receipt.status !== "merging") return replayMerge(receipt, task);
    if (!outcome.merged) {
      await tx.query(`UPDATE factory_merges SET status='failed',code=$2,"finishedAt"=clock_timestamp() WHERE id=$1`, [mergeId, outcome.code]);
      await factoryChanged(tx, task);
      return new FactoryMergeRefused(outcome.code, pullRequestUrl);
    }
    const source = await observeMerge(tx, task, mergeId, outcome);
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
    if (source !== 'mikka') return new FactoryMergeRefused('githubMergeHeadMoved', pullRequestUrl);
    const done = await finalizeMergedTask(tx, ctx.store, task, mergeId);
    return { status: "merged", mergeId, pullRequestUrl, binding: factoryBinding(done) };
  });
  // Commit the provider observation even when it is not the reviewed revision.
  if (result instanceof FactoryMergeRefused) throw result;
  return result;
}

/** Once the write was attempted, a negative read cannot prove a PUT never arrived. */
async function readBackUncertainMerge(
  ctx: MergeContext,
  actor: FactoryActor,
  mergeId: string,
  pullRequestUrl: string,
  token: string,
  repo: string,
  number: number,
): Promise<MergeResult> {
  let view: GitHubPullRequestView;
  try { view = await ctx.github.pullRequest(token, repo, number); }
  catch (error) {
    console.warn('[factory/merge] Uncertain merge readback failed', { mergeId, ...safeErrorSummary(error) });
    return { status: "merging", mergeId, pullRequestUrl };
  }
  if (view.merged) return settleMergeOutcome(ctx, actor, mergeId, { merged: true, headSha: view.headSha, mergeCommitSha: view.mergeCommitSha }, pullRequestUrl);
  return { status: "merging", mergeId, pullRequestUrl };
}

async function checkMergeClaim(ctx: MergeContext, actor: FactoryActor, task: FactoryTask, row: MergeClaimRow, token: MergeCredential): Promise<MergeResult> {
  if (row.status !== 'merging') return replayMerge(row, task);
  const pending = { status: 'merging' as const, mergeId: row.id, pullRequestUrl: row.pullRequestUrl };
  if (Date.now() - new Date(row.createdAt).getTime() < STALE_MERGING_MS) return pending;
  const credential = typeof token === 'function' ? await token() : token;
  const match = PULL.exec(row.pullRequestUrl);
  if (!credential || !match) return pending;
  return readBackUncertainMerge(ctx, actor, row.id, row.pullRequestUrl, credential, match[1], Number(match[2]));
}

async function executeFactoryMerge(
  ctx: MergeContext,
  actor: FactoryActor,
  input: unknown,
  token: MergeCredential,
  boundary?: FactoryMergeBoundary,
): Promise<MergeResult> {
  const req = ctx.acceptance.decision(actor, input);
  let credential = typeof token === 'string' ? token : null;
  const submit: FactoryMergeBoundary['claim'] = boundary?.claim ?? (work => withFactoryTransaction(ctx.pool, work));
  const claim = await submit(async (tx) => {
    const task = await ctx.acceptance.lockDecision(tx, actor, req.binding, 'merge');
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
    const refusal = await ctx.acceptance.approvalRefusal(tx, task, req);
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
  if ("existing" in claim) return checkMergeClaim(ctx, actor, claim.task!, claim.existing, token);

  const { id, pull } = claim;
  let view: GitHubPullRequestView;
  try { view = await ctx.github.pullRequest(credential!, pull.repo, pull.number); }
  catch (error) { return settleMergeOutcome(ctx, actor, id, { merged: false, code: error instanceof FactoryMergeRefused ? error.code : "githubUnavailable" }, pull.url); }
  if (view.merged) return settleMergeOutcome(ctx, actor, id, { merged: true, headSha: view.headSha, mergeCommitSha: view.mergeCommitSha }, pull.url);
  if (view.state === "closed") return settleMergeOutcome(ctx, actor, id, { merged: false, code: "githubMergeClosed" }, pull.url);
  if (view.headSha !== pull.sha) return settleMergeOutcome(ctx, actor, id, { merged: false, code: "githubMergeHeadMoved" }, pull.url);
  if (view.mergeableState === "dirty") return settleMergeOutcome(ctx, actor, id, { merged: false, code: "githubMergeConflict" }, pull.url);
  let result: Awaited<ReturnType<GitHubMergePort["merge"]>>;
  let invoked = false;
  try {
    const methods = await ctx.github.mergeMethods(credential!, pull.repo);
    if (!methods.length) return settleMergeOutcome(ctx, actor, id, { merged: false, code: "githubMergeBlocked" }, pull.url);
    const invoke = () => { invoked = true; return ctx.github.merge(credential!, pull.repo, pull.number, { sha: pull.sha, method: methods[0] }); };
    result = boundary ? await boundary.effect(id, pull, invoke) : await invoke();
  } catch (error) {
    if (!invoked) return settleMergeOutcome(ctx, actor, id, { merged: false, code: error instanceof FactoryMergeRefused ? error.code : 'githubUnavailable' }, pull.url);
    // The outcome is unknown: read it back rather than guess.
    return readBackUncertainMerge(ctx, actor, id, pull.url, credential!, pull.repo, pull.number);
  }
  if (result.merged) return settleMergeOutcome(ctx, actor, id, { merged: true, headSha: pull.sha, mergeCommitSha: result.mergeCommitSha }, pull.url);
  if (result.status < 400 || result.status >= 500 || result.status === 408)
    return readBackUncertainMerge(ctx, actor, id, pull.url, credential!, pull.repo, pull.number);
  return settleMergeOutcome(ctx, actor, id, { merged: false, code: refusalFor(result.status, view.mergeableState) }, pull.url);
}

/** Record a verified merge and reconcile any explicit accept-and-merge request. */
async function reconcilePullRequestMerged(
  ctx: MergeContext,
  input: { url: string; headSha: string | null; mergeCommitSha: string | null },
) {
  if (!PULL.test(input.url)) return { completed: 0 };
  // One statement: marks the deliveries merged (only those not yet marked) and reads the tasks waiting on the PR.
  const { rows: waiting } = await ctx.pool.query<{ id: string; userId: string }>(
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
    await withFactoryTransaction(ctx.pool, async (tx) => {
      const task = await ctx.store.lockTask(tx, userId, id);
      if (!task || task.stage !== "approval" || !["pending", "waiting"].includes(task.status)) return;
      const resolved = await resolveCandidatePull(tx, task);
      if (!resolved.ok || resolved.pull.url.toLowerCase() !== input.url.toLowerCase()) return;
      const pull = resolved.pull;
      const { rows: [active] } = await tx.query(`SELECT id,status FROM factory_merges WHERE "taskId"=$1 AND "candidateId"=$2 AND status IN ('merging','merged') FOR UPDATE`, [task.id, task.candidateId]);
      let mergeId = active?.id as string | undefined;
      const claimed = active?.status === 'merging' && await observeMerge(tx, task, active.id, input) === 'mikka';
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
      if (claimed) await finalizeMergedTask(tx, ctx.store, task, mergeId);
    });
  }
  return { completed };
}

export function createFactoryMerges(pool: Pool, authorize: FactoryAuthorize, store: FactoryApprovalStore, github: GitHubMergePort) {
  const acceptance = createAcceptance(pool, authorize, store);
  const ctx: MergeContext = { pool, store, github, acceptance };

  return {
    accept: acceptance.accept,
    /** A status check may observe an existing write. It cannot reserve or submit a merge. */
    async checkMerge(actor: FactoryActor, input: unknown, token: MergeCredential): Promise<MergeResult> {
      const { binding } = acceptance.decision(actor, input);
      const { task, claim } = await withFactoryTransaction(pool, async (tx) => {
        const task = await acceptance.lockDecision(tx, actor, binding, 'merge');
        const { rows: [claim] } = await tx.query<MergeClaimRow>(
          `SELECT status,code,id,"pullRequestUrl","candidateId","headSha",sha,"createdAt"
              FROM factory_merges WHERE "taskId"=$1 AND "candidateId"=$2 AND "userId"=$3
                AND status IN ('merging','merged') FOR UPDATE`,
          [task.id, task.candidateId, task.userId]);
        if (!claim || (claim.status === 'merging' && (binding.revision !== task.revision || binding.attemptId !== task.attemptId)))
          fail('factoryStale');
        return { task, claim };
      });
      return checkMergeClaim(ctx, actor, task, claim, token);
    },
    merge: (actor: FactoryActor, input: unknown, token: MergeCredential, boundary?: FactoryMergeBoundary): Promise<MergeResult> =>
      executeFactoryMerge(ctx, actor, input, token, boundary),
    pullRequestMerged: (input: { url: string; headSha: string | null; mergeCommitSha: string | null }) =>
      reconcilePullRequestMerged(ctx, input),
  };
}
