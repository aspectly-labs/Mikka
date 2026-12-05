import { createHash } from 'node:crypto'

export type LiveScope = { ownerId: string; workspaceId: string }

/** Both dimensions are signed; a person's other workspaces are different channels. */
export function liveChannelId(scope: LiveScope) {
  return createHash('sha256').update(JSON.stringify([scope.ownerId, scope.workspaceId])).digest('hex')
}
