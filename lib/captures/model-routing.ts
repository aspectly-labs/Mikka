import { z } from 'zod'
import { MODEL_ROUTING_DIFFICULTIES, MODEL_ROUTING_EFFORTS, MODEL_ROUTING_REASONS, MODEL_ROUTING_TIERS } from '../model-routing'

/** Frozen fields that may appear in the owner’s run evidence. */
const frozenRouting = {
  model: z.string().min(1).max(200),
  harness: z.enum(['claude_code', 'codex']),
  tier: z.enum(MODEL_ROUTING_TIERS),
  effort: z.enum(MODEL_ROUTING_EFFORTS).optional(),
  reason: z.enum(MODEL_ROUTING_REASONS),
  previousModel: z.string().min(1).max(200).optional(),
}
export const modelRoutingEvidenceSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), difficulty: z.enum([...MODEL_ROUTING_DIFFICULTIES, 'unknown']), ...frozenRouting }).strip(),
  z.object({ version: z.literal(2), required: z.enum([...MODEL_ROUTING_TIERS, 'unknown']), ...frozenRouting }).strip(),
])
