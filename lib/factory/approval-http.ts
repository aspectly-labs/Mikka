import { z } from "zod";
import { factoryWriteOriginAllowed } from "./http";
import type { FactoryHuman } from "./approval-contract";
import type { createFactoryApprovals } from "./approval";
import { PublicationDeferred } from "./publication-operation";
import { FactoryMergeRefused, type createFactoryMerges } from "./merge";

export interface ApprovalHttpRequest {
  actor: FactoryHuman | null;
  authorization: string | null;
  method: string;
  taskId: string;
  origin: string | null;
  url: string;
  body?: unknown;
  /** The person's own GitHub user token for `accept`, read only for that operation. Null when none is linked. */
  githubToken?: () => Promise<string | null>;
}

/** Browser cookies only. This handler is never registered as an MCP/daemon tool. */
export async function handleFactoryApproval(
  service: ReturnType<typeof createFactoryApprovals>,
  req: ApprovalHttpRequest,
  merges?: ReturnType<typeof createFactoryMerges>,
) {
  if (!req.actor || req.authorization)
    return { status: 401, body: { error: "factoryHumanRequired" } };
  if (!z.uuid().safeParse(req.taskId).success)
    return { status: 404, body: { error: "factoryNotFound" } };
  if (!["GET", "POST"].includes(req.method))
    return { status: 405, body: { error: "methodNotAllowed" } };
  if (req.method === "POST" && !factoryWriteOriginAllowed(req))
    return { status: 403, body: { error: "originRejected" } };
  try {
    if (req.method === "GET") {
      if (new URL(req.url).searchParams.get("view") === "ledger")
        return {
          status: 200,
          body: await service.ledger(req.actor, req.taskId),
        };
      const artifact = new URL(req.url).searchParams.get("artifact");
      return {
        status: 200,
        body: artifact
          ? await service.artifact(req.actor, req.taskId, artifact)
          : await service.evidence(req.actor, req.taskId),
      };
    }
    const parsed = z
      .object({
        operation: z.enum(["accept", "approve", "reject", "revoke", "publish", "reconcile"]),
        input: z
          .object({ binding: z.object({ taskId: z.uuid() }).passthrough() })
          .passthrough(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success || parsed.data.input.binding.taskId !== req.taskId)
      return { status: 422, body: { error: "factoryInvalid" } };
    const { operation, input } = parsed.data;
    if (operation === "accept") {
      if (!merges) return { status: 409, body: { error: "factoryAcceptanceUnavailable" } };
      const result = await merges.accept(req.actor, input, async () => (await req.githubToken?.()) ?? null);
      return { status: result.status === "merging" ? 202 : 200, body: result };
    }
    return { status: 200, body: await (operation === 'approve' ? service.approveAndPublish(req.actor, input) : service[operation](req.actor, input)) };
  } catch (error) {
    // GitHub refused the person's merge (or could not be asked): the task keeps waiting.
    if (error instanceof FactoryMergeRefused)
      return { status: 409, body: { error: error.code, pullRequestUrl: error.pullRequestUrl } };
    if (error instanceof PublicationDeferred)
      return {
        status: error.state === "pending" ? 202 : 409,
        body: {
          error: error.code,
          publicationId: error.publicationId,
          status: error.state,
          nextOperation: error.state === "failed" ? null : "reconcile",
        },
      };
    // #192's store may throw its own Error class; consume its public error code,
    // not an instanceof identity tied to a second copy of the stage module.
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      typeof error.code !== "string" ||
      !error.code.startsWith("factory")
    )
      throw error;
    return {
      status:
        error.code === "factoryNotFound"
          ? 404
          : error.code === "factoryHumanRequired"
            ? 401
            : error.code === "factoryInvalid"
              ? 422
              : 409,
      body: { error: error.code },
    };
  }
}
