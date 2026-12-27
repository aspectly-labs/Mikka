import { createHash } from 'node:crypto'
import { z } from 'zod'
import { agentProfileReferenceSchema } from './factory/agent-profile-reference'
import type { RunStatus } from './db/schema'

/** Reuse this key for retries of one logical dispatch, including after a lost response. */
export const dispatchRequestKey = z.string().trim().min(1).max(200)
export const dispatchInput = z.object({
  issueId: z.uuid(), agentId: z.uuid(), deviceRepoId: z.uuid(),
  note: z.string().trim().max(10_000).optional(),
  profileId: agentProfileReferenceSchema.optional(),
  requestKey: dispatchRequestKey.optional(),
})
export type DispatchInput = z.infer<typeof dispatchInput>
/** Server-selected credential identity; the public Factory dispatch schema stays unchanged. */
export interface DispatchCredential { subscriptionBindingId?: string }
export interface DispatchResult { runId: string; status: RunStatus; replayed: boolean }

/** Bind caller parameters, not mutable issue text or standing instructions. */
export function dispatchFingerprint(input: DispatchInput & DispatchCredential): string {
  const identity: unknown[] = [
    input.issueId, input.agentId, input.deviceRepoId, input.note ?? '',
  ]
  if (input.profileId) identity.push({ profileId: input.profileId })
  if (input.subscriptionBindingId) identity.push({ subscriptionBindingId: input.subscriptionBindingId })
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}
