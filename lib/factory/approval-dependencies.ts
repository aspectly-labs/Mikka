import type { PoolClient } from "pg";
import type { FactoryChange, FactoryFinish, FactoryRevisionBinding } from "./contract";
import type { FactoryCandidate as Candidate, FactoryTask as Task } from "./store";

export type { FactoryAuthorize } from "./store";
export type FactoryCandidate = Omit<Candidate, "taskId" | "runId">;
export type FactoryTask = Pick<Task,
  "id" | "userId" | "issueId" | "attemptId" | "candidateId" | "revision" | "stage" | "status"
> & { route?: { flowVersion?: number } };
export type FactoryGate = (
  tx: PoolClient,
  task: FactoryTask,
  attempt: unknown,
  change: FactoryFinish,
) => Promise<boolean>;

/** Approval can advance only to publish. The store owns the task and issue locks. */
export interface FactoryApprovalStore {
  lockTask(tx: PoolClient, userId: string, taskId: string): Promise<FactoryTask>;
  apply(
    userId: string,
    binding: FactoryRevisionBinding,
    eventId: string,
    change:
      | (FactoryFinish & { status: "passed" | "failed" | "blocked" })
      | (Extract<FactoryChange, { action: "advance" }> & { stage: "publish" })
      | Extract<FactoryChange, { action: "repair" | "retry_publication" }>,
    tx: PoolClient,
  ): Promise<{ task: FactoryTask }>;
}
