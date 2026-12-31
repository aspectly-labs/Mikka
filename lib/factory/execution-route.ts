import { z } from 'zod'
import type { PoolClient } from 'pg'
import { FactoryError } from './contract'

// A Worker executes its configured native harness, either on its registered
// device or in a cloud task machine. A model provider cannot choose a route.
const routes = [
  { routeId: 'cloud.claude_code', place: 'cloud', executor: 'cf_task_machine', harness: 'claude_code' },
  { routeId: 'cloud.codex', place: 'cloud', executor: 'cf_task_machine', harness: 'codex' },
  { routeId: 'device.claude_code', place: 'device', executor: 'local_daemon', harness: 'claude_code' },
  { routeId: 'device.codex', place: 'device', executor: 'local_daemon', harness: 'codex' },
  { routeId: 'device.cursor', place: 'device', executor: 'local_daemon', harness: 'cursor' },
] as const

/** The frozen receipt in factory_attempts.output.executionRoute. */
export const executionRouteSchema = z.strictObject({
  version: z.literal(1),
  routeId: z.string(),
  place: z.enum(['cloud', 'device']),
  executor: z.enum(['cf_task_machine', 'local_daemon']),
  harness: z.enum(['claude_code', 'codex', 'cursor']),
  provider: z.null(),
}).refine(receipt => routes.some(route =>
  route.routeId === receipt.routeId && route.place === receipt.place &&
  route.executor === receipt.executor && route.harness === receipt.harness
))
export type ExecutionRoute = z.infer<typeof executionRouteSchema>

/** Resolve the persisted device and frozen Worker together. A run carrying
 * its own executor or provider cannot be reinterpreted as a native run. */
export function executionRouteForRun(
  deviceKind: string | null | undefined,
  definition: { harness?: unknown; executor?: unknown; provider?: unknown } | null | undefined,
): ExecutionRoute {
  const place = deviceKind === 'local' ? 'device' : deviceKind === 'cloud' ? 'cloud' : null
  const route = routes.find(row => row.place === place && row.harness === definition?.harness)
  if (!route || definition?.executor != null || definition?.provider != null)
    throw new FactoryError('factoryRouteUnavailable')
  return { version: 1, ...route, provider: null }
}

/** Save the resolved route inside the dispatch transaction. */
export async function recordExecutionRoute(
  tx: Pick<PoolClient, 'query'>,
  input: { taskId: string; attemptId: string },
  route: ExecutionRoute,
) {
  await tx.query(`UPDATE factory_attempts SET output = output || $3::jsonb WHERE id=$1 AND "taskId"=$2`,
    [input.attemptId, input.taskId, JSON.stringify({ executionRoute: executionRouteSchema.parse(route) })])
}
