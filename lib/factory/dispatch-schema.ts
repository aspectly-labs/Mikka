import { z } from "zod";
import { bindingSchema } from "./contract";

export const factoryDispatchSchema = z
  .object({
    binding: bindingSchema,
    // Internal continuations already have an Agent. Bot tools only pass a checkout.
    agentId: z.uuid().transform(value => value.toLowerCase()).optional(),
    deviceRepoId: z.uuid().transform(value => value.toLowerCase()),
    note: z.string().trim().max(10000).optional(),
  })
  .strict();
export type FactoryDispatchInput = z.infer<typeof factoryDispatchSchema>;
