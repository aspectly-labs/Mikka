import { isDeepStrictEqual } from 'node:util';
import { readOnlyRunPolicy, runPolicySchema, type RunPolicy } from "@mikka/protocol/agent-policy";
import { FactoryError, factoryFlowVersion } from "./contract";
import { factoryEventId } from './event-id';
import { humanQuestionAnswerSchema, questionFingerprint } from './questions/contract';
import { factoryReviewCriteriaComplete, factoryReviewVerdict } from './validation';
import { intersectRunPolicy } from '../run-assignment-policy';
import { redactArtifact } from './evidence';
import type { FactoryTask } from "./store";
import type { QuestionCommandSource } from './question-command-sources';
import type { InheritedCommandObservation } from './inherited-command-observations';

export function isFailedTrustedCheck(a: { stage?: string; status?: string; output?: { completion?: { trustedFailureProvenance?: boolean } } } | undefined) {
  return !!a && ['review', 'verify'].includes(a.stage ?? '') && a.status === 'failed' && a.output?.completion?.trustedFailureProvenance === true;
}

export function assertValidRepairAnswerRow(
  task: FactoryTask,
  row: Record<string, any>,
  finish: Record<string, any> | undefined,
  childRunId: string | null,
  botMatches: boolean,
) {
  const previous = row.previous, candidate = row.candidate, repair = row.repair?.task;
  const savedExecute = Array.isArray(row.repair?.attempts) ? row.repair.attempts.find((a: { id: string }) => a.id === row.id) : undefined;
  const recorded = Number.isInteger(savedExecute?.position) ? row.repair.attempts.find((a: { position: number }) => a.position === savedExecute.position - 1) : undefined;
  const receipt = finish?.result?.task, check = previous.output?.check, completion = previous.output?.completion;
  const sameTask = (value: Record<string, unknown> | undefined) => value?.id === task.id && value.userId === task.userId && value.issueId === task.issueId && value.sourceEventId === task.sourceEventId;
  if (!candidate || !sameTask(repair) || repair.attemptId !== row.id || repair.stage !== 'execute' || repair.status !== 'pending' || repair.candidateId !== null ||
    row.stage !== 'execute' || row.position !== previous.position + 1 || (row.output?.requestEpoch ?? task.sourceEventId) !== task.sourceEventId ||
    savedExecute?.stage !== 'execute' || savedExecute.status !== 'pending' || savedExecute.position !== row.position || savedExecute.runId !== null ||
    recorded?.id !== previous.id || recorded.candidateId !== candidate.id || recorded.runId !== row.checkRunId || recorded.sessionId !== previous.sessionId || !isDeepStrictEqual(recorded.output, previous.output) ||
    row.request?.binding?.taskId !== task.id || !Number.isInteger(row.request.binding.revision) || row.request.binding.revision < 1 ||
    repair.revision !== row.request.binding.revision + 1 || receipt?.revision !== row.request.binding.revision ||
    ![factoryEventId('check-repair', previous.id), factoryEventId('check-recovery-apply-v2', previous.id)].includes(row.repairEventId) ||
    (childRunId ? row.runId !== childRunId || row.continuesRunId !== candidate.runId : row.id !== task.attemptId || row.runId !== null || task.stage !== 'execute' || task.status !== 'pending') ||
    (previous.output?.requestEpoch ?? task.sourceEventId) !== task.sourceEventId || !sameTask(receipt) || receipt.attemptId !== previous.id || receipt.candidateId !== candidate.id || receipt.stage !== previous.stage || receipt.status !== 'failed' ||
    !row.checkRunId || !['succeeded', 'failed', 'stopped'].includes(row.runStatus) || row.stopRequestedAt || row.retryOf || ['cancelled', 'revoked'].includes(row.stopReason) ||
    !row.runSessionId || row.runSessionId !== previous.sessionId || !botMatches ||
    completion?.trustedFailureProvenance !== true || completion.runId !== row.checkRunId || completion.stopReason !== row.stopReason || completion.error !== row.error ||
    check?.candidateId !== candidate.id || check.stage !== previous.stage || (check.requestEpoch ?? task.sourceEventId) !== task.sourceEventId ||
    row.kind !== 'acceptance' || !/^[a-f0-9]{40}$/.test(row.sha) || row.baseBranch !== row.sha || check.sha !== row.sha || check.repository !== candidate.repository || check.deviceRepoId !== row.deviceRepoId ||
    !Array.isArray(finish?.result?.attempts) || !isDeepStrictEqual(previous.output, finish.result.attempts.find((a: { id: string }) => a.id === previous.id)?.output) ||
    !isDeepStrictEqual(row.report?.check, completion.check) || !isDeepStrictEqual(row.report?.verify, completion.verify))
    throw new FactoryError('factorySourceMismatch');
}

export function validateConsumedAnswerInput(task: FactoryTask, row: Record<string, any>) {
  const link = row.questionContinuation;
  if (!row.id || !row.producerComplete || !row.epochMatches || !row.originMatches || row.status !== 'resolved' || row.stage !== 'execute' ||
    link.questionId !== row.id || link.originRunId !== row.originRunId || link.originSessionId !== row.originSessionId ||
    link.requireSessionResume !== true || row.sessionId !== row.originSessionId) throw new FactoryError('factorySourceMismatch');
  if (row.answerSource !== 'human' && row.answerSource !== 'human_event') return null;
  const parsed = humanQuestionAnswerSchema.safeParse(row.answer?.input);
  if (!parsed.success || !row.answeredAt || row.answer?.source !== row.answerSource || row.answer?.userId !== task.userId ||
    row.answerFingerprint !== questionFingerprint(row.answer)) throw new FactoryError('factorySourceMismatch');
  const input = parsed.data, reference = input.reference;
  if (input.answerId !== row.answerId || reference.questionId !== row.id || reference.originRunId !== row.originRunId ||
    reference.originSessionId !== row.originSessionId || reference.binding.taskId !== task.id || reference.binding.issueId !== task.issueId ||
    reference.binding.attemptId !== row.attemptId || reference.binding.candidateId !== row.candidateId ||
    questionFingerprint(reference.binding) !== questionFingerprint(row.waitingBinding) ||
    (row.answerSource === 'human_event' && (!row.ownerEventMatches || input.sourceEventId !== row.answerSourceEventId)))
    throw new FactoryError('factorySourceMismatch');
  return input;
}

export function formatBoundedProducerObservations(
  candidate: { id: string; executionSha: string; producerExecution: { runId: string; sessionId: string } },
  rows: Record<string, any>[],
  inherited: { records: InheritedCommandObservation[]; omitted: boolean },
) {
  const producer = candidate.producerExecution;
  const records = rows.slice(0, 32).reverse().map(({ inputJson, outputJson, ...record }) => ({ ...record,
    input: record.inputTruncated ? null : redactArtifact(JSON.parse(inputJson ?? 'null')),
    output: record.outputTruncated ? null : redactArtifact(JSON.parse(outputJson ?? 'null')) }));
  const current = { producerRunId: producer.runId, producerSessionId: producer.sessionId,
    candidateId: candidate.id, candidateSha: candidate.executionSha, earlierRecordsOmitted: rows.length > 32, records };
  let value = JSON.stringify({ ...current, inheritedRecords: inherited.records, inheritedRecordsOmitted: inherited.omitted });
  // Preserve the current producer's record budget. Never slice a historical
  // collection into something that could look like a complete observation.
  let retained = inherited.records;
  if (value.length > 24000 && inherited.records.length) {
    value = JSON.stringify({ ...current, inheritedRecords: [], inheritedRecordsOmitted: true });
    retained = [];
  }
  const sources: QuestionCommandSource[] = value.length <= 24000 && !inherited.omitted ? retained.map(record => ({
    runId: record.sourceRunId, sessionId: record.sourceSessionId, status: record.sourceStatus,
    recoveryEventId: record.recoveryEventId, candidateSha: record.candidateSha,
    outputChunkId: record.outputChunkId, observedAt: record.observedAt,
  })) : [];
  return {
    sources,
    rawLength: value.length,
    text: value.length <= 24000 ? value : value.slice(0, 24000) + '\n[Producer command observations truncated; missing observations cannot establish a pass.]',
  };
}

export function buildCheckMetadata(
  task: FactoryTask,
  row: Record<string, any>,
  hostPolicy: RunPolicy,
  observations: { sources: QuestionCommandSource[]; execution: { watermark: unknown; digest: string } } | null,
  priorReview: { digest: string } | null,
) {
  return {
    requestEpoch: task.sourceEventId,
    stage: task.stage,
    candidateId: row.id,
    sha: row.executionSha,
    repository: row.repository,
    environment: `device:${row.deviceId}`,
    candidateEnvironment: row.environment,
    command: row.kind === 'report' || row.kind === 'deliverable' || (task.stage === 'review' && factoryFlowVersion(task) === 2) ? null : row.verifyCommand,
    inferCommand: row.kind === 'repository' && !row.verifyCommand?.trim() && !(task.stage === 'review' && factoryFlowVersion(task) === 2),
    reportOnly: row.kind === 'deliverable' || row.kind === 'report' || (task.stage === 'review' && (factoryFlowVersion(task) === 2 || !row.verifyCommand?.trim())),
    deviceRepoId: row.deviceRepoId,
    policy: readOnlyRunPolicy(intersectRunPolicy(hostPolicy, row.policyCeiling ?? undefined)),
    ...(observations?.sources.length ? { questionCommandSources: observations.sources } : {}),
    ...(observations ? { questionExecutionObservation: { projectionVersion: 2, watermark: observations.execution.watermark, digest: observations.execution.digest } } : {}),
    ...(priorReview ? { priorReviewArtifactObservation: { digest: priorReview.digest } } : {}),
  };
}

export function validateCheckAssignmentRow(
  row: Record<string, any> | undefined,
  status: "running" | "waiting" | "blocked" | null,
  historical: { taskId: string; attemptId: string; candidateId: string | null; sourceEventId: string } | undefined,
  botMatches: boolean,
) {
  const check = row?.output?.check;
  const policy = runPolicySchema.safeParse(check?.policy);
  if (
    !row ||
    !["review", "verify"].includes(row.stage) ||
    (historical ? !["passed", "waiting", "blocked", "failed"].includes(row.status) : row.status !== status) ||
    row.kind !== "acceptance" ||
    row.retryOf ||
    row.stopRequestedAt ||
    !botMatches ||
    row.attemptStatus !== row.status ||
    row.attemptCandidateId !== row.candidateId ||
    check?.stage !== row.stage ||
    (check?.requestEpoch != null && check.requestEpoch !== row.sourceEventId) ||
    (row.output?.requestEpoch != null && row.output.requestEpoch !== row.sourceEventId) ||
    (historical && (check?.requestEpoch !== historical.sourceEventId || row.output?.requestEpoch !== historical.sourceEventId)) ||
    check?.candidateId !== row.candidateId ||
    check?.sha !== row.sha ||
    check?.repository !== row.repository ||
    check?.repository !== (row.remoteUrl ?? row.repoPath) ||
    row.baseBranch !== row.sha ||
    check?.deviceRepoId !== row.deviceRepoId ||
    check?.environment !== `device:${row.deviceId}` ||
    (check?.candidateEnvironment ?? check?.environment) !== row.environment ||
    !policy.success ||
    policy.data.readOnly !== true ||
    (!check?.command && check?.inferCommand !== true && check?.reportOnly !== true) ||
    (status === "waiting" && (!["deliverable", "report"].includes(row.candidateKind) ||
      check?.reportOnly !== true || check?.inferCommand !== false || check?.command !== null))
  )
    throw new FactoryError("factoryCheckBindingMismatch");
  return {
    baseBranch: row.sha as string,
    ...(check.command ? { verifyCommand: check.command as string } : {}),
    factoryCheck: { stage: row.stage as 'review' | 'verify', inferCommand: check.inferCommand === true, reportOnly: check.reportOnly === true },
    // Reuse the canonical read-only policy; network allow/ask/deny remains the host's.
    policy: readOnlyRunPolicy(policy.data),
  };
}

export function checkGateRunPassed(
  task: FactoryTask,
  assignment: ReturnType<typeof validateCheckAssignmentRow>,
  run: Record<string, any> | undefined,
  evidence: { runId: string; sessionId: string }[],
) {
  const report = run?.report;
  const reportOnly = assignment.factoryCheck.reportOnly;
  const command = assignment.verifyCommand ?? report?.verify?.command;
  const singleReview = task.stage === "review" && factoryFlowVersion(task) === 2;
  return !(
    run?.status !== "succeeded" ||
    run.stopReason !== "submitted" ||
    !run.sessionId ||
    !run.startedAt ||
    !run.finishedAt ||
    !Number.isFinite(new Date(run.startedAt).getTime()) ||
    !Number.isFinite(new Date(run.finishedAt).getTime()) ||
    new Date(run.finishedAt).getTime() < new Date(run.startedAt).getTime() ||
    report?.check?.sha !== assignment.baseBranch ||
    report?.check?.readOnly !== true ||
    (!reportOnly && (report?.verify?.status !== 'passed' || !command || report.verify.command !== command ||
      report.verify.exitCode !== 0 || report.verify.timedOut !== false || report.verify.signal !== null ||
      (!assignment.verifyCommand && !report.verify.inferredFrom?.trim()))) ||
    report.filesChanged?.length !== 0 ||
    (singleReview
      ? !factoryReviewCriteriaComplete(report) || factoryReviewVerdict(report) === 'changes_requested'
      : !report.criteria?.length || report.criteria.some(
          (c: { passed?: boolean; evidence?: string }) => c.passed !== true || !c.evidence?.trim(),
        )) ||
    evidence.some((e) => e.runId !== run.id || e.sessionId !== run.sessionId)
  );
}

/** Claim ownership, task/access/run locks and token issuance stay in #192 createFactoryClaim. */
function sameCommand(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  if (actual.trim() === expected.trim()) return true;
  // Codex records the shell wrapper, Claude records its Bash input directly.
  const wrapper = actual.match(/^(?:\/bin\/)?(?:bash|sh) -(?:lc|c) ([\s\S]+)$/);
  if (!wrapper) return false;
  const quoted = wrapper[1];
  if (quoted.startsWith("'") && quoted.endsWith("'"))
    return quoted.slice(1, -1).replaceAll("'\"'\"'", "'") === expected;
  if (quoted.startsWith('"') && quoted.endsWith('"')) {
    try {
      return JSON.parse(quoted) === expected;
    } catch {
      // boundary-fallback: Codex/Claude shell wrapper double-quoted arguments may not be valid JSON strings; non-JSON fails closed to non-match
      return false;
    }
  }
  return quoted === expected;
}

// Codex preserves MCP content blocks; Claude flattens the same text block into a JSON string.
function verifierMcpResultPassed(result: unknown): boolean {
  const text =
    typeof result === 'string'
      ? result
      : Array.isArray(result) && result.length === 1 && result[0]?.type === 'text' && typeof result[0].text === 'string'
        ? result[0].text
        : null;
  if (text === null) return false;
  try {
    return JSON.parse(text)?.exitCode === 0;
  } catch {
    // boundary-fallback: external MCP verify_command tool output text may be non-JSON error text instead of a JSON exit status
    return false;
  }
}

export function selectVerifierCommandChunks(rows: Record<string, any>[], command: string, includeFailure: boolean) {
  const matching = rows.filter((r) => sameCommand(r.command, command));
  const passed = matching.filter(
    (r) =>
      r.outputType === "tool-output-available" &&
      (r.toolName.toLowerCase() === 'mcp__mikka__verify_command'
        ? verifierMcpResultPassed(r.result)
        : typeof r.result === "string" || r.result?.exitCode === 0),
  );
  const selected = includeFailure
    ? [...passed, ...matching.filter((r) => !passed.includes(r))].slice(0, 10)
    : passed.slice(0, 1);
  return selected.flatMap((row) => [row.input as string, row.output as string]);
}
