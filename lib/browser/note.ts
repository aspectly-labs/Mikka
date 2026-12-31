import { z } from 'zod'

/** Element metadata belongs to the page. Only the note is the person's
 * annotation. A region on a cross-origin page carries geometry alone. */
const browserNoteSchema = z.object({
  n: z.number().int().positive(),
  kind: z.enum(['element', 'region']),
  url: z.url({ protocol: /^https?$/ }).max(2000),
  label: z.string().min(1).max(200),
  note: z.string().min(1).max(500),
  selector: z.string().max(1000).optional(),
  rect: z.object({
    x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative(),
    viewportWidth: z.number().nonnegative(), viewportHeight: z.number().nonnegative(),
  }).optional(),
})
export type BrowserNote = z.infer<typeof browserNoteSchema>
export const browserNotesSchema = z.array(browserNoteSchema).max(20)
