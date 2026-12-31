import { z } from "zod";

import { revisionBindingSchema, candidateSchema } from "./contract";
export {
  bindingSchema,
  candidateSchema,
  evidenceSchema,
  FactoryError,
} from "./contract";
export type { FactoryBinding, FactoryEvidence } from "./contract";

// Additive consumer contract: stage/candidate ownership remains #192's source.
export const skillTarget = z.object({
  action: z.literal("activate_skill"),
  target: z.literal("mikka-builtin:run-report"),
  targetEnvironment: z.enum(["preview", "production"]),
});
const approvalEvent = z.strictObject({ binding: revisionBindingSchema, eventId: z.uuid() });
const skillEvent = approvalEvent.extend(skillTarget.shape);
export const approvalRequest = skillEvent.extend({ candidate: candidateSchema });
export const publicationRequest = skillEvent.extend({ approvalId: z.uuid() });
/** Human "request changes" on the candidate awaiting approval. */
export const rejectRequest = approvalEvent.extend({
  candidateId: z.uuid(),
  note: z.string().trim().max(2000).optional(),
  // Artifact refs from the current evidence manifest the person marked as failing.
  failedEvidence: z.array(z.string().min(1).max(2000)).max(100).optional(),
});

/** Constructed only by the browser-session adapter, never from JSON/tool input. */
export interface FactoryHuman {
  userId: string;
  sessionId: string;
}
/** Authenticated host principal. A browser supplies its real session; an
 * existing backend transport supplies its authorized owner. Never JSON input. */
export interface FactoryActor {
  userId: string;
  sessionId?: string;
}
