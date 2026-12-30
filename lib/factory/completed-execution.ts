import { factoryNextStage, requiresSpecApproval } from './flow'
import { factoryBinding, factoryOutcome, type FactoryEvidence } from './contract'
import type { PoolClient } from 'pg'
import { runCaptureEvidence } from './evidence'
import { factoryEventId } from './event-id'
import { factoryExecutionKind } from './execution-kind'
import { deliveryCommits } from './execution-receipt'
import type { createFactoryStore, FactoryTask } from './store'

export function executionEvidenceEnvironment(deviceId: string | null, isAnswer: boolean) {
  return deviceId ? `device:${deviceId}` : isAnswer ? 'answer' : null
}

/** Consume the persisted successful execution through the canonical candidate and evidence gates. */
export async function completeFactoryExecution(tx: PoolClient, store: Pick<ReturnType<typeof createFactoryStore>, 'apply'>, task: FactoryTask, run: Record<string, any>): Promise<FactoryTask> {
  const userId = task.userId
  const eventId = factoryEventId('run-completion', run.id)
  const isAnswer = factoryOutcome(task) === 'answer'
  const sha = run.report?.publish?.commit ?? ((run.agentDefinition?.readOnly || !run.remoteUrl) ? run.report?.sourceCommit : undefined);
  const repository = run.remoteUrl ?? run.repoPath;
  const deliverable = factoryExecutionKind(run, run.agentDefinition?.readOnly) === 'deliverable';
  const environment = executionEvidenceEnvironment(run.deviceId, isAnswer);
  if (
    !run.sessionId ||
    !run.report ||
    !environment ||
    (task.stage === "execute" &&
      !isAnswer &&
      (!repository ||
        (deliverable ? !deliveryCommits.safeParse(run.report).success : typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha))))
  ) {
    const blocked = await store.apply(
      userId,
      factoryBinding(task),
      eventId,
      {
        action: "finish",
        status: "blocked",
        reason: isAnswer
          ? "Answer run ended without a traceable session and report; trusted recovery required"
          : "Run ended without a traceable session, report or exact repository candidate; trusted recovery required",
        evidence: [],
        output: { runId: run.id },
      },
      tx,
    );
    return blocked.task;
  } else {
    let current = task;
    if (task.stage === "execute" && !isAnswer) {
      const next = await store.apply(
        userId,
        factoryBinding(current),
        factoryEventId("run-candidate", run.id),
        {
          action: "candidate",
          runId: run.id,
          candidate: {
            sha: deliverable ? null : sha,
            ...(deliverable ? { kind: 'deliverable' as const } : run.agentDefinition?.readOnly || !run.remoteUrl ? { kind: 'report' as const } : {}),
            repository,
            environment,
            scope: `issue:${task.issueId}`,
          },
        },
        tx,
      );
      current = next.task;
    }
    const report: FactoryEvidence = {
      artifact: `run-report:${run.id}`,
      kind: "report",
      runId: run.id,
      sessionId: run.sessionId,
      candidateId: current.candidateId,
      sha: task.stage === "execute" && !deliverable && !isAnswer ? sha : null,
      environment,
      recordedAt: (run.finishedAt ?? new Date()).toISOString(),
    };
    const next = await store.apply(
      userId,
      factoryBinding(current),
      eventId,
      {
        action: "finish",
        status: "passed",
        reason: isAnswer ? "Persisted completed answer run and report matched" : "Persisted completed Harness run and artifact matched",
        // The report, then the screenshots and recordings the run took.
        evidence: [report, ...(await runCaptureEvidence(tx, { id: run.id, userId }, report))],
        output: { runId: run.id },
      },
      tx,
    );
    if (next.task.status !== 'passed' || requiresSpecApproval(task)) return next.task;
    const stage = await factoryNextStage(tx, next.task);
    if (!stage) return next.task;
    const advanced = await store.apply(
      userId,
      factoryBinding(next.task),
      factoryEventId("run-advance", run.id),
      {
        action: "advance",
        stage,
        reason:
          task.stage === "spec"
            ? "Spec run complete; execution pending"
            : stage === "approval"
              ? "The repair and its validation are ready for the person. The prior review covered the earlier candidate."
              : "Exact candidate awaits independent review",
      },
      tx,
    );
    return advanced.task;
  }
}
