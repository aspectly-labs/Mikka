import { factoryFlowVersion } from './contract'
import { executionMatchesCandidate } from './execution-receipt'
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { CAPTURE_MAX_BYTES } from '@mikka/protocol/capture';
import type { RunReport } from '@mikka/protocol/run';
import {
  evidenceSchema,
  FactoryError,
  type FactoryEvidence,
} from "./approval-contract";
import type { FactoryApprovalStore, FactoryCandidate, FactoryTask } from "./approval-dependencies";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { agentRuns as runs, runCaptures, runCaptureSteps, runChunks } from "../db/schema";
import type { FactoryAttempt } from "./store";
import { JSONB_UUID_PATTERN } from "../primitives/jsonb-predicates";
import { maskCredentials } from "../secrets/mask";
import { completedRecoveryEvidence, readDeliverableSnapshotReceipt } from './deliverable-snapshot';

export const FACTORY_VISUAL_EVIDENCE_REQUIRED = 'factory_visual_evidence_required';
export const FACTORY_PUBLIC_EVIDENCE_REQUIRED = 'factory_public_evidence_required';
export const factoryEvidenceBlockReason = (code: string) => code === FACTORY_PUBLIC_EVIDENCE_REQUIRED
  ? 'The current candidate PR must contain confirmed public links to its checked visual evidence before handoff.'
  : 'The current implementation run has no ready screenshot or recording. Record the running application, test or API result, or rendered documentation before handoff.';

/** The producer's stored media, never a reviewer capture, text claim or an old
 * candidate's evidence. Upload completion owns byte validation and storage. */
export async function hasFactoryVisualEvidence(tx: PoolClient, task: Pick<FactoryTask, 'id' | 'userId' | 'issueId' | 'candidateId'>,
  /** The store supplies the locked producer before recording its finish or
   * immutable recovery receipt in the same transaction. */
  completedProducer?: { runId: string; sessionId: string }): Promise<boolean> {
  if (!task.candidateId) return false;
  const { rows: [producer] } = await tx.query(`SELECT c.*,r.report,r."sessionId",
      EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=c."taskId" AND a."runId"=r.id
        AND a.stage='execute' AND a."sessionId"=r."sessionId") AS "sessionMatches"
    FROM factory_candidates c JOIN agent_runs r ON r.id=c."runId" AND r."userId"=$3 AND r."issueId"=$4
    WHERE c.id=$1 AND c."taskId"=$2 AND r.status='succeeded' AND r."stopReason"='submitted'
      AND r."stopRequestedAt" IS NULL AND r."sessionId" IS NOT NULL AND r."sessionId"<>''
      AND r."startedAt" IS NOT NULL AND r."finishedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=c."taskId" AND a."runId"=r.id AND a.stage='execute') FOR SHARE OF c,r`,
  [task.candidateId, task.id, task.userId, task.issueId]);
  if (!producer || !executionMatchesCandidate(producer.report, producer)) return false;
  if (!producer.sessionMatches && !(completedProducer && completedProducer.runId === producer.runId && completedProducer.sessionId === producer.sessionId)) {
    const recovered = await recoveredExecutionEvidence(tx, task, producer);
    if (!recovered || recovered.sessionId !== producer.sessionId) return false;
  }
  const { rowCount } = await tx.query(`SELECT id FROM run_captures WHERE "runId"=$1 AND "userId"=$2 AND status='ready'
    AND ("issueId" IS NULL OR "issueId"=$5)
    AND ((kind='image' AND "contentType" IN ('image/png','image/jpeg','image/webp') AND size BETWEEN 1 AND $3)
      OR (kind='video' AND "contentType" IN ('video/mp4','video/webm') AND size BETWEEN 1 AND $4))
    AND sha256 ~ '^[a-f0-9]{64}$' AND (NULLIF("storageKey",'') IS NOT NULL OR octet_length("inlineContent")=size)
    LIMIT 1 FOR SHARE`, [producer.runId, task.userId, CAPTURE_MAX_BYTES.image, CAPTURE_MAX_BYTES.video, task.issueId]);
  return rowCount === 1;
}

/** A refusal is returned so the caller can commit the blocked state. Other
 * failures still throw and roll back the whole transaction. */
export async function factoryHandoffEvidenceError(tx: PoolClient, task: FactoryTask,
  completedProducer?: { runId: string; sessionId: string }, retryPublicationRunId?: string): Promise<FactoryError | null> {
  if (!await hasFactoryVisualEvidence(tx, task, completedProducer)) return new FactoryError(FACTORY_VISUAL_EVIDENCE_REQUIRED);
  const { assertFactoryPublicationEvidence } = await import('../captures/publication');
  try { await assertFactoryPublicationEvidence(tx, task, retryPublicationRunId); }
  catch (error) {
    if ((error as { code?: string } | null)?.code === FACTORY_PUBLIC_EVIDENCE_REQUIRED) return new FactoryError(FACTORY_PUBLIC_EVIDENCE_REQUIRED, { cause: error });
    throw error;
  }
  return null;
}

/** Direct approval/merge of an older pending task must use the same gate as
 * stage advancement. Return the error; throw it only after COMMIT. */
export async function blockFactoryApprovalWithoutEvidence(tx: PoolClient, task: FactoryTask, store: FactoryApprovalStore, eventId: string): Promise<FactoryError | null> {
  const error = await factoryHandoffEvidenceError(tx, task);
  if (!error) return null;
  await store.apply(task.userId, { taskId: task.id, revision: task.revision }, eventId, {
    action: 'finish', status: 'blocked', reason: factoryEvidenceBlockReason(error.code), evidence: [],
    output: { evidenceGate: { code: error.code, candidateId: task.candidateId } },
  }, tx);
  return error;
}

/** What a screenshot or recording entry shown to the reviewer carries. */
export interface FactoryCaptureEvidence {
  captureId: string;
  contentType: string;
  title: string;
  size: number;
  durationMs: number | null;
  /** A recording's timeline (Figma 13): each step's offset and the agent's own description. */
  steps?: { atMs: number; label: string }[];
}

export function digest(value: unknown): string {
  // JSONB canonical key ordering must survive DB round trips.
  function canonical(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object" && !(v instanceof Date))
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, x]) => [k, canonical(x)]),
      );
    return v;
  }
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
const candidateIdentity = (c: FactoryCandidate) => ({
  sha: c.sha,
  repository: c.repository,
  environment: c.environment,
  scope: c.scope,
  ...(c.kind && c.kind !== 'repository' ? { kind: c.kind } : {}),
});

/** Defense in depth for existing text artifacts; never copy credentials into ledgers. */
export function redactArtifact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactArtifact);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        /password|token|secret|credential|authorization|cookie|api.?key/i.test(
          k,
        )
          ? "[REDACTED]"
          : redactArtifact(v),
      ]),
    );
  if (typeof value !== "string") return value;
  // GitHub tokens (including ghs_<id>_<JWT>) and JWTs, whole: the same patterns as persisted run output.
  return maskCredentials(value, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED]")
    .replace(
      /\b(?:sk-[\w-]+|mka_[\w]+|mkr_[\w]+)\b/g,
      "[REDACTED]",
    )
    .replace(
      /\b(password|token|secret|api[_-]?key|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, "$1[REDACTED]@");
}

const artifactId = new RegExp(JSONB_UUID_PATTERN);

/** Lock only the referenced sources of this attempt. Resolve them in receipt
 * order so duplicates and the first failing reference survive batching. */
async function attemptArtifacts(tx: PoolClient, task: FactoryTask, candidate: FactoryCandidate,
  attempt: Pick<FactoryAttempt, "stage" | "evidence"> & Pick<FactoryEvidence, "runId" | "sessionId">) {
  if (!attempt.evidence.length) throw new FactoryError("factoryEvidenceRequired");
  const db = drizzle(tx);
  const [run] = await db.select({
    id: runs.id, report: sql<RunReport | null>`${runs.report}`, stopReason: runs.stopReason, sessionId: runs.sessionId,
    status: runs.status, stopRequestedAt: runs.stopRequestedAt, startedAt: runs.startedAt, finishedAt: runs.finishedAt,
  }).from(runs).where(and(eq(runs.id, attempt.runId), eq(runs.userId, task.userId), eq(runs.issueId, task.issueId))).for("share");
  if (!run || run.status !== "succeeded" || run.stopRequestedAt || !run.sessionId ||
      run.sessionId !== attempt.sessionId || !run.startedAt || !run.finishedAt)
    throw new FactoryError("factoryEvidenceMismatch");
  if (attempt.stage === "execute" && (run.stopReason !== "submitted" ||
      (candidate.kind === "deliverable" ? candidate.sha !== null : !executionMatchesCandidate(run.report, candidate))))
    throw new FactoryError("factoryEvidenceMismatch");

  const chunkIds: string[] = [], captureIds: string[] = [];
  const refs: FactoryEvidence[] = [];
  let failure: "factoryEvidenceMismatch" | "factoryArtifactMissing" | undefined;
  // Don't wait on a later writer after a known error. Earlier sources still take precedence.
  for (const value of attempt.evidence) {
    const ref = evidenceSchema.safeParse(value).data;
    if (!ref || ref.candidateId !== candidate.id || ref.sha !== candidate.sha || ref.environment !== candidate.environment ||
        ref.runId !== attempt.runId || ref.sessionId !== attempt.sessionId) {
      failure = "factoryEvidenceMismatch";
      break;
    }
    if (ref.kind === "report" && ref.artifact === `run-report:${run.id}` && run.report) {
      if (Date.parse(ref.recordedAt) < run.finishedAt.getTime()) failure = "factoryEvidenceMismatch";
    } else {
      const id = ref.kind === "log" && ref.artifact.startsWith("run-chunk:") ? ref.artifact.slice("run-chunk:".length)
        : ref.kind === "screenshot" || ref.kind === "video" ? captureIdOf(ref.artifact) : null;
      if (!id || !artifactId.test(id)) failure = "factoryArtifactMissing";
      else (ref.kind === "log" ? chunkIds : captureIds).push(id);
    }
    if (failure) break;
    refs.push(ref);
  }

  const chunks = chunkIds.length ? await db.select({
    id: runChunks.id, chunk: sql<unknown>`${runChunks.chunk}`, createdAt: runChunks.createdAt,
  }).from(runChunks).where(and(inArray(runChunks.id, chunkIds), eq(runChunks.runId, run.id))).for("share") : [];
  const logs = new Map(chunks.map(row => [`run-chunk:${row.id}`, row]));
  const captures = captureIds.length ? await db.select({
    captureId: runCaptures.id, kind: runCaptures.kind, contentType: runCaptures.contentType, title: runCaptures.title,
    size: sql<number>`COALESCE(${runCaptures.size},0)`, durationMs: runCaptures.durationMs, updatedAt: runCaptures.updatedAt,
    steps: sql<FactoryCaptureEvidence["steps"]>`ARRAY(
      SELECT json_build_object('atMs',s."atMs",'label',s.label) FROM ${runCaptureSteps} s
      WHERE ${runCaptures}.kind='video' AND s."captureId"=${runCaptures}.id AND s."userId"=${task.userId}
      ORDER BY s."atMs",s."createdAt" LIMIT 200)`,
  }).from(runCaptures).where(and(inArray(runCaptures.id, captureIds), eq(runCaptures.runId, run.id),
    eq(runCaptures.userId, task.userId), or(isNull(runCaptures.issueId), eq(runCaptures.issueId, task.issueId)),
    eq(runCaptures.status, "ready"))).for("share") : [];
  const media = new Map(captures.map(row => [captureArtifact(row.captureId), row]));

  const { startedAt, finishedAt } = run;
  const sources = refs.map(ref => {
    let raw: unknown = run.report, sourceTime = finishedAt;
    let capture: FactoryCaptureEvidence | undefined;
    if (ref.kind === "log") {
      const chunk = logs.get(ref.artifact);
      if (!chunk) throw new FactoryError("factoryArtifactMissing");
      raw = chunk.chunk;
      sourceTime = chunk.createdAt;
    } else if (ref.kind === "screenshot" || ref.kind === "video") {
      const row = media.get(ref.artifact);
      if (!row) throw new FactoryError("factoryArtifactMissing");
      const { kind, updatedAt, steps, ...metadata } = row;
      if (kind !== (ref.kind === "screenshot" ? "image" : "video"))
        throw new FactoryError("factoryEvidenceMismatch");
      raw = metadata;
      capture = kind === "video" ? { ...metadata, steps } : metadata;
      sourceTime = updatedAt;
    }
    if (ref.kind !== "report" && Date.parse(ref.recordedAt) < sourceTime.getTime()) throw new FactoryError("factoryEvidenceMismatch");
    return { ref, raw, capture, sourceTime: sourceTime.toISOString(),
      startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString() };
  });
  if (failure) throw new FactoryError(failure);
  return sources;
}

const CAPTURE_PREFIX = "run-capture:";
const CAPTURE_ARTIFACT = /^run-capture:[a-f0-9-]{36}$/;
export const captureArtifact = (id: string) => `${CAPTURE_PREFIX}${id}`;
export const captureIdOf = (artifact: string) =>
  CAPTURE_ARTIFACT.test(artifact) ? artifact.slice(CAPTURE_PREFIX.length) : null;

/** Evidence entries are capped per finish (contract.ts). */
const MAX_EVIDENCE = 100;

/**
 * The run's ready screenshots and recordings as evidence references next to
 * `base` (its report), oldest first. Trusted reconcilers call this; an agent
 * cannot name a capture of another run.
 */
export async function runCaptureEvidence(
  tx: PoolClient,
  run: { id: string; userId: string },
  base: FactoryEvidence,
  room = MAX_EVIDENCE - 1,
): Promise<FactoryEvidence[]> {
  if (room <= 0) return [];
  const { rows } = await tx.query(
    `SELECT c.id,c.kind,c."updatedAt" FROM run_captures c
      JOIN agent_runs r ON r.id=c."runId" AND r."userId"=c."userId"
      WHERE c."runId"=$1 AND c."userId"=$2 AND (c."issueId" IS NULL OR c."issueId"=r."issueId") AND c.status='ready'
      ORDER BY c."createdAt",c.id LIMIT $3`,
    [run.id, run.userId, room],
  );
  return rows.map((row) => ({
    ...base,
    artifact: captureArtifact(row.id),
    kind: row.kind === "video" ? "video" : "screenshot",
    recordedAt: new Date(
      Math.max(new Date(base.recordedAt).getTime(), row.updatedAt.getTime()),
    ).toISOString(),
  }));
}

/** An owner-consumed completion has its own immutable receipt. The old blocked
 * attempt stays blocked; only its canonical completed-run evidence is projected. */
async function recoveredExecutionEvidence(tx: PoolClient, task: Pick<FactoryTask,'id'|'userId'|'issueId'>, candidate: FactoryCandidate & { runId: string }) {
  const completed = await completedRecoveryEvidence(tx, task, candidate);
  if (completed || candidate.kind !== 'deliverable') return completed;
  const retained = await readDeliverableSnapshotReceipt(tx, task, candidate.id);
  if (!retained) return null;
  const original = retained.completion;
  const evidence = original.evidence.map((value: unknown) => {
    const parsed = evidenceSchema.safeParse(value);
    if (!parsed.success || parsed.data.candidateId !== retained.previous.id || parsed.data.sha !== null ||
      parsed.data.environment !== retained.previous.environment || parsed.data.runId !== original.runId ||
      parsed.data.sessionId !== original.sessionId) throw new FactoryError('factoryEvidenceMismatch');
    // This is an explicit projection in the current manifest. The persisted
    // source receipt and original report remain byte-for-byte unchanged.
    return { ...parsed.data, candidateId: candidate.id };
  });
  return { ...original, evidence, deliverableSnapshotRecoveryEventId: retained.eventId,
    deliverableSnapshotReceiptDigest: retained.receiptDigest, originalEvidenceCandidateId: retained.previous.id,
    deliverableSnapshotSha: retained.snapshot.head, deliverableSnapshotTree: retained.snapshot.tree };
}

export async function approvalEvidence(tx: PoolClient, task: FactoryTask, requestedArtifact?: string) {
  const {
    rows: [candidate],
  } = await tx.query<FactoryCandidate & { runId: string }>(
    'SELECT * FROM factory_candidates WHERE id=$1 AND "taskId"=$2',
    [task.candidateId, task.id],
  );
  if (!candidate) throw new FactoryError("factoryEvidenceRequired");
  const { rows } = await tx.query(
    "SELECT * FROM factory_attempts WHERE \"taskId\"=$1 AND \"candidateId\"=$2 AND stage IN ('execute','review','verify') ORDER BY position",
    [task.id, candidate.id],
  );
  const singleReview = factoryFlowVersion(task) === 2;
  // An earlier review is historical feedback on its original candidate. It is
  // shown separately and never becomes evidence that the repaired head passed.
  const history = singleReview ? (await tx.query(`SELECT a.id,a.status,a."candidateId",c.sha,a."runId",a."sessionId",a.reason,a.output,a.evidence
    FROM factory_attempts a JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
    WHERE a."taskId"=$1 AND a.stage='review' AND a."candidateId"<>$2 AND a."runId" IS NOT NULL
      AND a.status IN ('passed','failed','blocked','waiting') ORDER BY a.position`, [task.id, candidate.id])).rows : [];
  const currentReview = rows.filter(a => a.stage === 'review').at(-1);
  const stages = singleReview ? ['execute', ...(currentReview ? ['review'] : [])] : ['execute', 'review', 'verify'];
  if (singleReview && !currentReview && !history.length) throw new FactoryError('factoryIndependentEvidenceRequired');
  const latest = stages.map(stage => rows.filter(a => a.stage === stage).at(-1));
  const reviewHistory = history.map(a => ({
    attemptId: a.id, candidateId: a.candidateId, sha: a.sha, status: a.status,
    runId: a.runId, sessionId: a.sessionId, appliesToCurrentCandidate: false as const,
    reason: redactArtifact(a.reason), findings: redactArtifact(a.output?.completion?.findings ?? []),
    evidence: (a.evidence ?? []).flatMap((value: unknown) => {
      const ref = evidenceSchema.safeParse(value);
      return ref.success && ref.data.candidateId === a.candidateId && ref.data.sha === a.sha &&
        ref.data.runId === a.runId && ref.data.sessionId === a.sessionId ? [ref.data] : [];
    }),
  }));
  const recovered = latest[0] ? null : await recoveredExecutionEvidence(tx, task, candidate);
  if (recovered) latest[0] = recovered;
  if (
    latest.some(
      (a) => !a || (a.status !== "passed" && a !== recovered) || !a.runId || !a.sessionId,
    ) ||
    new Set(latest.map((a) => a?.runId)).size !== latest.length ||
    new Set(latest.map((a) => a?.sessionId)).size !== latest.length
  )
    throw new FactoryError("factoryIndependentEvidenceRequired");
  const artifacts = [];
  const evidence: FactoryEvidence[] = [];
  // Screenshots and recordings, shown to the reviewer. Approval binds the
  // candidate commit (a new commit voids it); like Factory.ai, Warp, Devin
  // and Codex, it does not bind capture files, so these stay out of the
  // manifest the evidence digest covers.
  const captures = [];
  const shown = [];
  let selected;
  for (const attempt of latest) {
    const sources = await attemptArtifacts(tx, task, candidate, attempt);
    for (const { ref, raw, capture, ...timestamps } of sources) {
      // `sha256` is the digest of the record read back, as for every entry;
      // for a capture that is its metadata, never the file.
      const entry = {
        stage: attempt.stage,
        attemptId: attempt.id,
        ...(attempt === recovered ? { completionRecoveryEventId: recovered.completionRecoveryEventId, completionEventId: recovered.completionEventId,
          ...(recovered.deliverableSnapshotRecoveryEventId ? { deliverableSnapshotRecoveryEventId: recovered.deliverableSnapshotRecoveryEventId,
            deliverableSnapshotReceiptDigest: recovered.deliverableSnapshotReceiptDigest, originalEvidenceCandidateId: recovered.originalEvidenceCandidateId,
            deliverableSnapshotSha: recovered.deliverableSnapshotSha, deliverableSnapshotTree: recovered.deliverableSnapshotTree } : {}) } : {}),
        ...ref,
        ...timestamps,
        sha256: digest(raw),
      };
      if (capture) {
        const shownCapture = { ...entry, ...capture };
        captures.push(shownCapture);
        shown.push(shownCapture);
        continue;
      }
      if (!selected && ref.artifact === requestedArtifact)
        selected = { ...ref, raw: redactArtifact(raw), capture, ...timestamps, sourceSha256: entry.sha256 };
      artifacts.push(entry);
      evidence.push(ref);
      shown.push(entry);
    }
  }
  const manifest = {
    candidateId: candidate.id,
    candidate: candidateIdentity(candidate),
    artifacts,
    ...(singleReview ? { reviewHistory } : {}),
  };
  return {
    manifest,
    evidenceDigest: digest(manifest),
    /** What the reviewer sees: the manifest's entries plus the run-capture ones, in order. */
    view: { ...manifest, artifacts: shown },
    captures,
    evidence,
    selected,
  };
}
