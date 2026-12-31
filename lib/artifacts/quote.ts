import { z } from 'zod'

/** A selection in an artifact or an element in its reader. The host never
 * interprets text in the user's message as a reference. */
export const artifactQuoteSchema = z.object({
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  kind: z.enum(['text', 'element']),
  text: z.string().min(1).max(2000),
  label: z.string().max(200).optional(),
  selector: z.string().max(1000).optional(),
})
export type ArtifactQuote = z.infer<typeof artifactQuoteSchema>
