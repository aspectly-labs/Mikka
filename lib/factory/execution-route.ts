import { z } from 'zod'
import type { PoolClient } from 'pg'
import { FactoryError } from './contract'

/**
 * #3081: the versioned, explicit place × harness execution-route contract.
 *
 * Every Factory-bound run resolves to exactly one route at queue time; the
 * resolved route is frozen on the attempt as its audit receipt. There is no
 * `auto` fallback (#537): an unmatched place/harness/provider combination is
 * refused, never substituted with another harness, place or provider.
 *
 * This module is the route contract and resolver only. Place, harness, model,
 * credential and repository authorization stay with the existing queue
 * admission checks (device membership, cloud runtimes, run-model selection);
 * this resolver verifies the admitted result belongs to the declared matrix
 * instead of re-deciding it.
 */

export const EXECUTION_ROUTE_VERSION = 1 as const

/**
 * Where a stage run executes. `device` is the person's own machine
 * (`devices.kind='local'`, the registered daemon); `cloud` is Mikka's
 * Cloudflare task machine (`devices.kind='cloud'`).
 */
type ExecutionPlace = 'cloud' | 'device'

/**
 * The executor that runs the run on a place: the native CLI inside the CF
 * task machine, the local daemon's native CLI, or the Eve Software Factory
 * adapter for a third-party provider.
 */
type ExecutorKind = 'cf_task_machine' | 'local_daemon' | 'eve_factory'

/** Native harnesses a person can select for a task run (lib/task-create-command.ts). */
const ROUTE_HARNESSES = ['claude_code', 'codex'] as const
type RouteHarness = (typeof ROUTE_HARNESSES)[number]

interface RouteRow {
  routeId: string
  place: ExecutionPlace
  executor: ExecutorKind
  harness: RouteHarness | null
}

/**
 * The user-specified execution matrix (issue #3081, epic #3076). Five declared
 * routes; ordinary Bot chat keeps its existing Eve Agent Runtime and is not a
 * route here. `cloud.eve_factory` is the versioned third-party marker: its
 * adapter (#3082) binds this route to a run inside the same FactoryTask
 * lifecycle — no parallel `eveTasks` table.
 */
export const EXECUTION_ROUTES = [
  { routeId: 'cloud.claude_code', place: 'cloud', executor: 'cf_task_machine', harness: 'claude_code' },
  { routeId: 'cloud.codex', place: 'cloud', executor: 'cf_task_machine', harness: 'codex' },
  { routeId: 'device.claude_code', place: 'device', executor: 'local_daemon', harness: 'claude_code' },
  { routeId: 'device.codex', place: 'device', executor: 'local_daemon', harness: 'codex' },
  { routeId: 'cloud.eve_factory', place: 'cloud', executor: 'eve_factory', harness: null },
] as const satisfies readonly RouteRow[]

/** A provider id a person or host adapter may select on the Eve factory
 * route: the model provider name, never a credential value. */
const routeProviderSchema = z.string().trim().min(1).max(128)
  .regex(/^[a-z0-9][a-z0-9_.:/-]*$/i)

/** An explicit selection a host adapter can ask the resolver to admit. */
export const executionRouteSelectionSchema = z.strictObject({
  place: z.enum(['cloud', 'device']),
  harness: z.enum(ROUTE_HARNESSES).optional(),
  provider: routeProviderSchema.optional(),
}).refine(value => Boolean(value.harness) !== Boolean(value.provider), {
  message: 'exactly one of harness or provider',
})

/** The frozen receipt shape persisted on `factory_attempts.output.executionRoute`. */
export const executionRouteSchema = z.strictObject({
  version: z.literal(EXECUTION_ROUTE_VERSION),
  routeId: z.string().trim().min(1).max(64),
  place: z.enum(['cloud', 'device']),
  executor: z.enum(['cf_task_machine', 'local_daemon', 'eve_factory']),
  harness: z.enum(ROUTE_HARNESSES).nullable(),
  provider: routeProviderSchema.nullable(),
}).refine(receipt => EXECUTION_ROUTES.some(route =>
  route.routeId === receipt.routeId && route.place === receipt.place &&
  route.executor === receipt.executor && route.harness === receipt.harness &&
  (route.executor === 'eve_factory') === (receipt.provider !== null)
))
export type ExecutionRoute = z.infer<typeof executionRouteSchema>

const UNAVAILABLE = 'factoryRouteUnavailable'

/**
 * Resolve an explicit place × harness/provider selection to its one route.
 * `harness` and `provider` are mutually exclusive; a provider executes only
 * through the Eve factory adapter on cloud. Unmatched combinations throw
 * `factoryRouteUnavailable` — an explicit refusal, never a fallback.
 */
export function resolveExecutionRoute(selection: {
  place: ExecutionPlace
  harness?: string | null
  provider?: string | null
}): ExecutionRoute {
  const selectionResult = executionRouteSelectionSchema.safeParse({
    place: selection.place,
    harness: selection.harness?.trim() || undefined,
    provider: selection.provider?.trim() || undefined,
  })
  if (!selectionResult.success) throw new FactoryError(UNAVAILABLE)
  const { place, harness, provider } = selectionResult.data
  const route = EXECUTION_ROUTES.find(row => row.place === place && row.harness === (harness ?? null))
  if (!route) throw new FactoryError(UNAVAILABLE)
  return { version: EXECUTION_ROUTE_VERSION, ...route, provider: provider ?? null }
}

/** `devices.kind` → route place. Any other value resolves no place. */
export function deviceKindToPlace(kind: string | null | undefined): ExecutionPlace | null {
  return kind === 'cloud' ? 'cloud' : kind === 'local' ? 'device' : null
}

/**
 * The route a persisted run actually takes, derived from its own device row
 * and frozen harness. The run's stored rows are the authority: a tampered or
 * inconsistent combination is refused, not reinterpreted.
 */
export function executionRouteForRun(run: { deviceKind?: string | null; harness?: string | null; provider?: string | null }): ExecutionRoute {
  const place = deviceKindToPlace(run.deviceKind)
  if (!place) throw new FactoryError(UNAVAILABLE)
  // #3082: a frozen Eve Factory definition carries the admitted third-party
  // provider in place of a native harness; the resolver refuses the
  // combination rather than substituting a native route.
  return resolveExecutionRoute({ place, harness: run.harness, provider: run.provider })
}

/**
 * Persist the resolved route on the attempt inside the dispatch transaction.
 * Reads without a receipt have no recorded route.
 */
export async function recordExecutionRoute(
  tx: Pick<PoolClient, 'query'>,
  input: { taskId: string; attemptId: string },
  route: ExecutionRoute,
) {
  await tx.query(`UPDATE factory_attempts SET output = output || $3::jsonb WHERE id=$1 AND "taskId"=$2`,
    [input.attemptId, input.taskId, JSON.stringify({ executionRoute: executionRouteSchema.parse(route) })])
}
