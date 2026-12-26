import type { PresenceProof } from '@mikka/protocol/live-presence'

export type ListLiveRead = {
  ownerId: string
  /** The authenticated reader's owned personal transport, or slow fallback. */
  workspaceId: string | null
  deadline?: { at: string; afterMs: number }
  /** Live keys' revisions, read before this list (lib/live/revisions.ts). */
  revisions?: Record<string, number>
  /** A device-dependent read needs an acknowledged watch before its presence
   * fallback can stop. Null explicitly retains it; absent means no dependency. */
  presence?: PresenceProof | null
}

export class ListReadScopeError extends Error {
  constructor(readonly kind: 'owner' | 'workspace') { super('List read scope changed'); this.name = 'ListReadScopeError' }
}
