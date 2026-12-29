import type { PoolClient } from 'pg'
import type { LiveScope } from './scope'
import { readBatchOwnerScope } from '../desktop-rpc/read-batch-context'

type Database = Pick<PoolClient, 'query'>

/** Owner-wide reads use the owner's real personal workspace as their private
 * transport. This never creates a workspace, borrows a selected team, or grants
 * access to any content. The ordinary reader still authorizes every request. */
export async function ownerLiveScopes(workspaceDatabase: Database, ownerIds: readonly string[]): Promise<LiveScope[]> {
  if (!ownerIds.length) return []
  // mikka_workspaces_personal_owner_unique and the membership primary key
  // (workspaceId, userId) limit this join to one active home per owner.
  const { rows } = await workspaceDatabase.query<LiveScope>(
    `SELECT w."userId" AS "ownerId",w.id AS "workspaceId" FROM mikka_workspaces w
      JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=w."userId" AND m.status='active'
      WHERE w."userId"=ANY($1::text[]) AND w.kind='personal'`, [ownerIds],
  )
  return rows
}

export async function ownerLiveScope(workspaceDatabase: Database, ownerId: string): Promise<LiveScope | null> {
  const rows = await ownerLiveScopes(workspaceDatabase, [ownerId])
  return rows[0] ?? null
}

/** Only a list's read-before-data path may share this observation. Writers and
 * after-COMMIT notification targets always use the fresh reader above. */
export function ownerLiveReadScope(workspaceDatabase: Database, ownerId: string): Promise<LiveScope | null> {
  return readBatchOwnerScope(workspaceDatabase, ownerId, () => ownerLiveScope(workspaceDatabase, ownerId))
}
