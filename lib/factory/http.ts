import { deploymentSwitch } from '@/lib/deployment-switches'
import { issueMutationsEnabled } from "@/lib/coordinator/issue-tools-enabled";
import { RouteResponse } from "@/lib/server-runtime/server";
import { factoryDispatchSchema, type FactoryDispatchInput } from "./dispatch-schema";
import type { FactoryDispatchResult } from "./dispatch";
import { maskFactoryNote } from "./note-mask";
import { logCodedError } from "@mikka/protocol/coded-error";
import { z } from "zod";
import type { Pool } from "pg";
import { factoryBinding, revisionBindingSchema, FactoryError } from "./contract";
import type { createFactoryStore } from "./store";
import type { FactoryTaskReader } from "./task-view";

export type FactoryStore = ReturnType<typeof createFactoryStore>;
export interface FactoryRequest {
  userId: string | null;
  method: string;
  taskId: string;
  origin: string | null;
  url: string;
  body?: unknown;
}

export function factoryWriteOriginAllowed(req: Pick<FactoryRequest, "origin" | "url">) {
  const origin = URL.parse(req.origin ?? "");
  return (origin?.protocol === "http:" || origin?.protocol === "https:") && origin.origin === URL.parse(req.url)?.origin;
}

/** Human text the ledger persists (factory_tasks.route/reason, factory_events.request) is masked first. */
function maskRouteText(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  if (typeof out.rationale === "string") out.rationale = maskFactoryNote(out.rationale);
  for (const key of ["missingInformation", "missingPermissions"] as const) {
    const list = out[key];
    if (Array.isArray(list)) out[key] = list.map((item) => (typeof item === "string" ? maskFactoryNote(item) : item));
  }
  return out;
}

function requireFactoryWrites() {
  if (!issueMutationsEnabled() || !deploymentSwitch("factoryRouting") || !deploymentSwitch("factoryLifecycle"))
    throw new FactoryError("factoryLifecycleUnavailable");
}

/** The registered endpoint chooses the operation. Route replays return 200.
 * Dispatch replays use the original attempt and masked input from the ledger. */
export async function handleFactoryPost(
  request: Request,
  userId: string | null,
  operation: { route: FactoryStore["route"] } | { dispatch: (userId: string, input: FactoryDispatchInput) => Promise<FactoryDispatchResult> },
) {
  const reply = (status: number, body: unknown) =>
    RouteResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  if (!userId) return reply(401, { error: "authRequired" });
  if (!factoryWriteOriginAllowed({ origin: request.headers.get("origin"), url: request.url }))
    return reply(403, { error: "originRejected" });
  try {
    requireFactoryWrites();
    // A deployment pause takes precedence even if the in-flight body was truncated.
    const body: unknown = await request.json()
      .catch((cause) => { throw new FactoryError("factoryInvalid", { cause }); })
      .finally(requireFactoryWrites);
    if ("route" in operation) {
      const { task } = await operation.route(userId, maskRouteText(body));
      return reply(200, { taskId: task.id, stage: task.stage, status: task.status, binding: factoryBinding(task), task });
    }
    const parsed = factoryDispatchSchema.safeParse(body);
    if (!parsed.success) throw new FactoryError("factoryInvalid");
    const { task, runId, replayed, binding } = await operation.dispatch(userId, parsed.data);
    return reply(replayed ? 200 : 201, { taskId: task.id, runId, stage: task.stage, status: task.status, replayed, binding, task });
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    const status = error.code === "factoryNotFound" || error.code === "factoryLifecycleUnavailable" ? 404
      : error.code === "factoryInvalid" ? 422 : 409;
    return reply(status, { error: error.code });
  }
}

const controlSchema = z
  .object({
    binding: revisionBindingSchema,
    eventId: z.uuid(),
    action: z.enum(["cancel", "revoke", "retry", "repair", "recheck"]),
    reason: z.string().trim().min(1).max(4000),
  })
  .strict();
/** List contract: 401 authRequired, 422 factoryInvalid (bad issueId), 404 factoryNotFound
 * (missing or not visible, never 403 to avoid an existence leak), 503 factoryUnavailable
 * (database or other unexpected failure, no detail in the body). Nothing else is reachable. */
export function factoryListStatus(code: string) {
  if (code === "factoryNotFound") return 404;
  if (code === "factoryInvalid") return 422;
  return 503;
}
/** Read-only discovery; identity is always supplied by the session adapter. */
export async function handleFactoryList(
  store: FactoryStore,
  req: { userId: string | null; issueId: string | null },
): Promise<{ status: number; body: unknown }> {
  if (!req.userId) return { status: 401, body: { error: "authRequired" } };
  if (!z.uuid().safeParse(req.issueId).success)
    return { status: 422, body: { error: "factoryInvalid" } };
  try {
    return {
      status: 200,
      body: await store.listForIssue(req.userId, req.issueId!),
    };
  } catch (error) {
    const status = error instanceof FactoryError ? factoryListStatus(error.code) : 503;
    // Server-side only, masked: class name and code, never params or messages.
    if (status === 503) {
      const code = (error as { code?: unknown } | null)?.code;
      console.error("factory list unavailable", { error: (error as Error | null)?.constructor?.name ?? "unknown", code: typeof code === "string" ? code : "unknown" });
    }
    return { status, body: { error: status === 503 ? "factoryUnavailable" : (error as FactoryError).code } };
  }
}
/** Session identity comes from the adapter. No runtime pass, dispatch or approval API. */
export async function handleFactory(
  store: FactoryStore,
  req: FactoryRequest,
): Promise<{ status: number; body: unknown }> {
  if (!req.userId) return { status: 401, body: { error: "authRequired" } };
  if (!z.uuid().safeParse(req.taskId).success)
    return { status: 404, body: { error: "factoryNotFound" } };
  if (req.method !== "GET" && req.method !== "POST")
    return { status: 405, body: { error: "methodNotAllowed" } };
  if (req.method === "POST" && !factoryWriteOriginAllowed(req))
    return { status: 403, body: { error: "originRejected" } };
  try {
    if (req.method === "GET")
      return { status: 200, body: await store.read(req.userId, req.taskId) };
    const parsed = controlSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.binding.taskId !== req.taskId)
      return { status: 422, body: { error: "factoryInvalid" } };
    const { binding, eventId, action, reason } = parsed.data;
    // A refused handoff is committed as blocked before returning a conflict.
    const result = action === 'recheck'
      ? (await store.recheckCandidate(req.userId, binding, eventId, maskFactoryNote(reason))).result
      : await store.apply(req.userId, binding, eventId, { action, reason: maskFactoryNote(reason) });
    return {
      status: result.refusal ? 409 : 200,
      // A person typed this reason; mask before it reaches task/attempt rows.
      body: result.refusal ? { ...result, error: result.refusal.code } : result,
    };
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    if (req.method === "POST") logCodedError(error, { taskId: req.taskId });
    return {
      status:
        error.code === "factoryNotFound"
          ? 404
          : error.code === "factoryInvalid"
            ? 422
            : 409,
      body: { error: error.code },
    };
  }
}

export async function handleFactoryTaskView<T extends object>(
  read: FactoryTaskReader<T>,
  pool: Pool,
  store: Pick<FactoryStore, "readTask">,
  input: Pick<FactoryRequest, "userId" | "taskId">,
) {
  if (!input.userId) return { status: 401, body: { error: "authRequired" } };
  if (!z.uuid().safeParse(input.taskId).success) return { status: 404, body: { error: "factoryNotFound" } };
  try {
    return { status: 200, body: await read(pool, store, input.userId, input.taskId) };
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    return { status: error.code === "factoryNotFound" ? 404 : 409, body: { error: error.code } };
  }
}
