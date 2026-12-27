import { z } from 'zod'
import { isReservedWorkspaceSlug, WORKSPACE_SLUG_PATTERN } from '@/lib/workspace-slug'

const workspaceSlugSchema = z.string().trim().toLowerCase().min(3).max(64).regex(WORKSPACE_SLUG_PATTERN)
  .refine(slug => !isReservedWorkspaceSlug(slug), { message: 'workspaceSlugReserved' })

export const updateWorkspaceInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  slug: workspaceSlugSchema.optional(),
  icon: z.string().max(400_000).nullable().optional(),
  taskPrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,4}$/).nullable().optional(),
})

export type UpdateWorkspaceInput = z.input<typeof updateWorkspaceInput>
