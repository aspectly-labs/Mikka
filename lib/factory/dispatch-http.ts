import { factoryRoutingError, factoryWriteOriginAllowed } from "./http";
import type { FactoryDispatchInput, FactoryDispatchResult } from "./dispatch";

export type FactoryDispatchFn = (userId: string, input: FactoryDispatchInput) => Promise<FactoryDispatchResult>;
export interface FactoryDispatchRequest {
  userId: string | null;
  origin: string | null;
  url: string;
  body: unknown;
  /** Same gate as the Coordinator dispatch tool: issue mutations + routing + lifecycle flags. */
  enabled: boolean;
}

export { factoryMutationEnabled as factoryDispatchEnabled } from "./http";

/**
 * POST /api/factory/tasks: non-LLM dispatch entry, modeled on Devin's
 * "create session". It reuses the exact dispatch used by the Coordinator tool
 * (factoryRuntimeForBot(null).dispatch), so permissions (session-owned issue),
 * the factory_events audit receipt and replay/idempotency are identical.
 *
 * Idempotency: keyed on the binding's attemptId (factory_events eventId
 * `dispatch-v2:<attemptId>`), no Idempotency-Key header. The same binding with
 * the same body (agentId, deviceRepoId, masked note) replays the first run: 200,
 * replayed: true, same runId. The same binding with any other body (e.g. a
 * different note) is 409 factoryReplayMismatch; a binding whose revision,
 * attemptId or candidateId no longer matches the task is 409 factoryStale. Notes
 * are compared after masking, so two notes differing only in a masked secret
 * count as the same request.
 */
export async function handleFactoryDispatch(
  dispatch: () => Promise<FactoryDispatchFn>,
  req: FactoryDispatchRequest,
): Promise<{ status: number; body: unknown }> {
  if (!req.userId) return { status: 401, body: { error: "authRequired" } };
  if (!factoryWriteOriginAllowed(req))
    return { status: 403, body: { error: "originRejected" } };
  if (!req.enabled) return { status: 404, body: { error: "factoryLifecycleUnavailable" } };
  try {
    const result = await (await dispatch())(req.userId, req.body as FactoryDispatchInput);
    return {
      status: result.replayed ? 200 : 201,
      body: {
        taskId: result.task.id,
        runId: result.runId,
        stage: result.task.stage,
        status: result.task.status,
        replayed: result.replayed,
        binding: result.binding,
        task: result.task,
      },
    };
  } catch (error) {
    return factoryRoutingError(error);
  }
}
