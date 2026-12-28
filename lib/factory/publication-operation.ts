import { z } from "zod";
import {
  bindingSchema,
  candidateSchema,
  FactoryError,
} from "./approval-contract";
import { publicationAction } from "./approval-contract";
import { digest } from "./evidence";

const baseAuthorization = z
  .object({
    approvalId: z.uuid(),
    ownerId: z.string().min(1),
    expiresAt: z.iso.datetime(),
    binding: bindingSchema,
    eventId: z.uuid(),
    action: publicationAction,
    target: z.string().min(1),
    targetEnvironment: z.string().min(1),
  })
  .strict();
const authorization = baseAuthorization
  .extend({ humanSessionId: z.string().min(1) })
  .strict();
export interface PublicationInput {
  idempotencyKey: string;
  candidate: z.infer<typeof candidateSchema>;
  authorization?: z.infer<typeof authorization>;
  /** Trusted service hook under task/permission locks, immediately before the native registry write. */
  beforeCreate?: () => Promise<void>;
}
export function publicationBindingHash(input: PublicationInput) {
  const a = authorization.safeParse(input.authorization);
  if (
    !a.success ||
    !a.data.binding.candidateId ||
    !z.uuid().safeParse(input.idempotencyKey).success ||
    !candidateSchema.safeParse(input.candidate).success
  )
    throw new FactoryError("factoryPublicationBindingRequired");
  return digest({
    publicationId: input.idempotencyKey,
    candidate: input.candidate,
    authorization: a.data,
  });
}
