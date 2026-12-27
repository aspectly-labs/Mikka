import { z } from 'zod'
import { ARTIFACT_MAX_BYTES, ARTIFACT_TITLE_MAX } from './limits'

export const artifactShareVisibilityInput = z.enum(['private', 'workspace', 'link'])
export const artifactShareInput = z.tuple([z.uuid(), artifactShareVisibilityInput.optional()])

// Allow overhead above ARTIFACT_MAX_BYTES.markdown (matching HTTP MAX_BODY_BYTES) so
// oversized user edits reach saveArtifactVersion and return typed `artifactContentTooLarge`.
const ARTIFACT_EDIT_TRANSPORT_MAX_CHARS = ARTIFACT_MAX_BYTES.markdown + 128 * 1024

export const artifactSaveVersionPayload = z.strictObject({
  title: z.string().max(ARTIFACT_TITLE_MAX * 4).optional(),
  content: z.string().max(ARTIFACT_EDIT_TRANSPORT_MAX_CHARS),
  expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
})

export const artifactSaveVersionInput = z.tuple([z.uuid(), artifactSaveVersionPayload])
