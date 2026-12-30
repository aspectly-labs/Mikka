import type { PoolClient } from 'pg'
import { savedWorkerRouting, type WorkerRouting } from '../../lib/factory/worker-contract'

type Assignment = Pick<WorkerRouting, 'model' | 'harness' | 'source'> & Partial<Pick<WorkerRouting, 'effort'>> &
  ({place: 'cloud'} | {place: 'device'; deviceId: string; agentId: string})

/** Seed a previously saved assignment. Deliberately permits a device or key
 * that has gone offline since setup, so admission can be tested separately. */
export async function seedWorkerAssignments(db: Pick<PoolClient, 'query'>,
  scope: { ownerId: string; workspaceId: string }, assignment: Assignment,
  workers: string[] = ['planner', 'implementer', 'reviewer']) {
  const route = savedWorkerRouting.parse(assignment)
  await db.query(`INSERT INTO factory_worker_routes(owner_id,workspace_id,worker_id,version,routing)
    SELECT $1,$2,id,2,$3::jsonb FROM unnest($4::text[]) id
    ON CONFLICT (owner_id,workspace_id,worker_id) DO UPDATE
      SET version=factory_worker_routes.version+1, routing=excluded.routing`,
  [scope.ownerId,scope.workspaceId,JSON.stringify(route),workers])
}
