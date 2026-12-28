import { z } from "zod";
import {
  bindingSchema,
  candidateSchema,
  FactoryError,
  publicationRequest,
} from "./approval-contract";
import { digest } from "./evidence";

const authorization = publicationRequest.extend({
  ownerId: z.string().min(1),
  expiresAt: z.iso.datetime(),
  binding: bindingSchema,
  humanSessionId: z.string().min(1),
});
export interface PublicationInput {
  idempotencyKey: string;
  candidate: z.infer<typeof candidateSchema>;
  authorization: z.infer<typeof authorization>;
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
/** Historical publication status surfaced to the original client. */
export class PublicationDeferred extends FactoryError {
  constructor(
    public publicationId: string,
    public state: "pending" | "uncertain" | "failed",
  ) {
    super(
      state === "pending"
        ? "factoryPublicationPending"
        : state === "failed"
          ? "factoryPublicationFailed"
          : "factoryPublicationUncertain",
    );
  }
}
