import 'server-only'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { inDatabaseTransaction } from '@/lib/db/request-scope'
import { currentTransactionBoundary } from '@/lib/db/transaction-boundary'
import { workspaceSecrets } from '@/lib/db/secrets-schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import type { WorkspaceTransaction } from '@/lib/workspace-access'
import { ActionFailureError } from '@/lib/action-error'
import {
  environmentRepositories,
  type EnvironmentConfiguration,
  type EnvironmentRepository,
  type EnvironmentScope,
  type ProjectExecutionSnapshot,
  type ProjectSetupRecipe,
} from './contracts'

export type Reader = Parameters<typeof withTaskWorkspace>[0]
export const actorId = (reader: Reader) => typeof reader === 'string' ? reader : reader.id
export type EnvironmentRow = {
  id: string; workspaceId: string; name: string; revision: number; configuration: EnvironmentConfiguration
  instructions?: string; archivedAt: Date | null; defaultMachineSize: string | null
  scope: EnvironmentScope; ownerId: string | null; repositories: unknown
}
/** The columns every EnvironmentRow read selects, unqualified. */
export const environmentColumns = sql.raw(`id,"workspaceId",name,configuration,instructions,revision,"archivedAt","defaultMachineSize",scope,"ownerId",repositories`)

type ResourceLease = { userId: string; workspaceId: string; tx: WorkspaceTransaction; active: boolean; boundary: object | undefined }
const resourceLease = new AsyncLocalStorage<ResourceLease>()
const currentResourceLease = () => {
  const held = resourceLease.getStore()
  return held?.active && held.boundary === currentTransactionBoundary() ? held : undefined
}

/** Acquire before the APP transaction. Nested Factory queues borrow the same
 * lease; the shared locks survive savepoints and last through the owner's COMMIT.
 * An existing APP owner without that lease must not invert the two databases. */
export async function withProjectResourceLease<T>(reader: Reader, workspaceId: string, work: (tx: WorkspaceTransaction) => Promise<T>, requireExisting = false): Promise<T> {
  const scope = taskReaderScope(reader)
  if (scope.workspaceId && scope.workspaceId !== workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  const held = currentResourceLease()
  if (held?.active && held.userId === scope.userId && held.workspaceId === workspaceId) return work(held.tx)
  if (requireExisting || inDatabaseTransaction() || held?.active) throw new ActionFailureError('projectEnvironmentUnavailable')
  return withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('mikka-team-relations',0))`)
    await resourceLock(tx, workspaceId, false)
    const lease: ResourceLease = { userId: scope.userId, workspaceId, tx, active: true, boundary: currentTransactionBoundary() }
    try { return await resourceLease.run(lease, () => work(tx)) }
    finally { lease.active = false }
  })
}

export function requireProjectResourceLease(userId: string, workspaceId: string) {
  const held = currentResourceLease()
  if (!held?.active || held.userId !== userId || held.workspaceId !== workspaceId) throw new ActionFailureError('projectEnvironmentUnavailable')
}

/** A continuation may retain its frozen configuration only while that exact
 * repository/branch/environment selection is still admitted. Never combine a
 * historical Environment with a newly selected branch or rewrite the snapshot. */
export function assertFrozenProjectExecution(frozen: ProjectExecutionSnapshot, admitted: ProjectExecutionSnapshot) {
  if (frozen.workspaceId !== admitted.workspaceId || frozen.projectId !== admitted.projectId || frozen.repositoryKey !== admitted.repositoryKey || frozen.baseBranch !== admitted.baseBranch) throw new ActionFailureError('projectRepositoryDenied')
  if ((frozen.environment?.id ?? null) !== (admitted.environment?.id ?? null) || (frozen.environment?.revision ?? null) !== (admitted.environment?.revision ?? null)) throw new ActionFailureError('projectEnvironmentUnavailable')
}

/** Called after the queue locks the actual device repository and Agent. */
export function assertProjectExecutionTarget(snapshot: ProjectExecutionSnapshot, target: { userId: string; workspaceId: string; repositoryKey: string | null; runtime: 'local' | 'cloud'; harness: string }) {
  requireProjectResourceLease(target.userId, target.workspaceId)
  if (snapshot.workspaceId !== target.workspaceId || snapshot.repositoryKey !== target.repositoryKey) throw new ActionFailureError('projectRepositoryDenied')
  const environment = snapshot.environment
  if (environment && ((environment.runtime !== 'any' && environment.runtime !== target.runtime) || (environment.harness !== 'any' && environment.harness !== target.harness))) throw new ActionFailureError('projectEnvironmentUnavailable')
}

export async function resourceLock(tx: WorkspaceTransaction, workspaceId: string, write: boolean) {
  await tx.execute(write
    ? sql`select pg_advisory_xact_lock(hashtextextended(${'project-resources:' + workspaceId},0))`
    : sql`select pg_advisory_xact_lock_shared(hashtextextended(${'project-resources:' + workspaceId},0))`)
}

export async function resourceWriteLock(tx: WorkspaceTransaction, workspaceId: string) {
  // Configuration edits cannot upgrade an admission's shared lease. Every
  // independent writer takes relation -> resource -> entity locks, matching
  // admission and Project lifecycle operations across the split databases.
  if (currentResourceLease()) throw new ActionFailureError('projectResourceConflict')
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('mikka-team-relations',0))`)
  await resourceLock(tx, workspaceId, true)
}

export async function memberRole(tx: WorkspaceTransaction, reader: Reader, workspaceId: string) {
  const [member] = await tx.select({ role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, actorId(reader)), eq(workspaceMembers.status, 'active')))
  return member?.role ?? null
}

export async function admin(tx: WorkspaceTransaction, reader: Reader, workspaceId: string) {
  if (await memberRole(tx, reader, workspaceId) !== 'admin') throw new ActionFailureError('workspaceAccessDenied')
}

/** A personal environment (「仅我」) exists only for its owner: every read, write and run admission treats it
 * as missing for anyone else, administrators included. A shared one is visible to every member. */
export function environmentVisibleTo(row: Pick<EnvironmentRow, 'scope' | 'ownerId'>, userId: string) {
  return row.scope === 'workspace' || row.ownerId === userId
}

/** Who edits, archives and restores an environment's setup: its owner, and for a shared one also administrators. */
export function environmentManageableBy(row: Pick<EnvironmentRow, 'scope' | 'ownerId'>, userId: string, role: 'admin' | 'member' | null) {
  if (!role) return false
  return row.ownerId === userId || (row.scope === 'workspace' && role === 'admin')
}

export const visibleEnvironment = (userId: string) => sql`(scope='workspace' or "ownerId"=${userId})`

/** The environment's repository rows. A row written before the repositories column (or by an older writer)
 * has only configuration.repositoryKeys: those are its start rows. */
export function environmentRepositoryRows(row: Pick<EnvironmentRow, 'configuration' | 'repositories'>): EnvironmentRepository[] {
  const keys = Array.isArray(row.configuration?.repositoryKeys) ? row.configuration.repositoryKeys : []
  const stored = environmentRepositories.safeParse(row.repositories ?? [])
  const rows = stored.success ? stored.data : []
  const byKey = new Map(rows.map(item => [item.key, item]))
  // repositoryKeys stays authoritative for the start rows, so an older writer's list is never contradicted.
  const start = keys.map(key => ({ ...(byKey.get(key) ?? { key, baseBranch: null, primary: false }), key, clone: 'start' as const }))
  const demand = rows.filter(item => item.clone === 'demand' && !keys.includes(item.key))
  let primary = false
  return [...start, ...demand].map(item => {
    const keep = item.primary && !primary
    primary ||= keep
    return { ...item, primary: keep }
  })
}

export async function audit(tx: WorkspaceTransaction, reader: Reader, workspaceId: string, kind: string, resourceId: string | null, detail: object) {
  await tx.execute(sql`insert into workspace_resource_events(id,"workspaceId","actorId",kind,"resourceId",detail)
    values(${randomUUID()},${workspaceId},${actorId(reader)},${kind},${resourceId},${JSON.stringify(detail)}::jsonb)`)
}

export async function secretsFit(workspaceId: string, configuration: EnvironmentConfiguration, repositoryKey?: string | null) {
  if (!configuration.secretIds.length) return
  const ids = [...new Set(configuration.secretIds)]
  const secrets = await db.select({ id: workspaceSecrets.id, scopeType: workspaceSecrets.scopeType, scopeRef: workspaceSecrets.scopeRef })
    .from(workspaceSecrets).where(and(eq(workspaceSecrets.workspaceId, workspaceId), inArray(workspaceSecrets.id, ids)))
  const repo = repositoryKey?.startsWith('v2/github.com/') ? repositoryKey.slice('v2/github.com/'.length) : null
  if (secrets.length !== ids.length || (repositoryKey !== undefined && secrets.some(secret => secret.scopeType === 'repository' && secret.scopeRef !== repo))) {
    throw new ActionFailureError('projectEnvironmentUnavailable')
  }
}

function setupRecipe(configuration: EnvironmentConfiguration): ProjectSetupRecipe | null {
  const setup = configuration.setup
  return setup ? { copyFiles: setup.copyFiles, ...(setup.command !== undefined ? { command: setup.command } : {}),
    ...(setup.maintenance !== undefined ? { maintenance: setup.maintenance } : {}) } : null
}

async function recordSetupVersion(tx: WorkspaceTransaction, workspaceId: string, id: string, revision: number, configuration: EnvironmentConfiguration) {
  const recipe = setupRecipe(configuration)
  await tx.execute(sql`insert into workspace_environment_setup_versions ("workspaceId","environmentId",revision,recipe)
    select ${workspaceId}::uuid,${id}::uuid,${revision}::integer,nullif(${JSON.stringify(recipe)}::jsonb,'null'::jsonb)
    where not exists (select 1 from (select recipe from workspace_environment_setup_versions where "workspaceId"=${workspaceId}
      and "environmentId"=${id} order by revision desc limit 1) latest
      where latest.recipe is not distinct from nullif(${JSON.stringify(recipe)}::jsonb,'null'::jsonb))`)
}

export type EnvironmentWrite = {
  configuration: EnvironmentConfiguration; repositories: EnvironmentRepository[]; revision: number; archivedAt: Date | null
  defaultMachineSize?: string | null; instructions?: string; scope?: EnvironmentScope; ownerId?: string | null
}

export async function persistEnvironment(tx: WorkspaceTransaction, reader: Reader, workspaceId: string, id: string, name: string, write: EnvironmentWrite) {
  const { configuration, repositories, revision, archivedAt, defaultMachineSize, instructions } = write
  // Absent optional columns keep their saved values across archive, restore and setup rollback.
  // Scope and owner are set when the row is made; only share/unshare changes them.
  const keepSize = defaultMachineSize === undefined
  const keepInstructions = instructions === undefined
  await tx.execute(sql`insert into workspace_environments(id,"workspaceId",name,configuration,repositories,instructions,revision,"archivedAt","createdBy","updatedBy","defaultMachineSize",scope,"ownerId")
    values(${id},${workspaceId},${name},${JSON.stringify(configuration)}::jsonb,${JSON.stringify(repositories)}::jsonb,${instructions ?? ''},${revision},${archivedAt},${actorId(reader)},${actorId(reader)},${defaultMachineSize ?? null},${write.scope ?? 'workspace'},${write.ownerId ?? null})
    on conflict(id) do update set name=excluded.name,configuration=excluded.configuration,repositories=excluded.repositories,revision=excluded.revision,"archivedAt"=excluded."archivedAt","updatedBy"=excluded."updatedBy","updatedAt"=now(),
      instructions=CASE WHEN ${keepInstructions} THEN workspace_environments.instructions ELSE excluded.instructions END,
      "defaultMachineSize"=CASE WHEN ${keepSize} THEN workspace_environments."defaultMachineSize" ELSE excluded."defaultMachineSize" END`)
  await recordSetupVersion(tx, workspaceId, id, revision, configuration)
}

/** Present rows replace the saved ones and set repositoryKeys to the start rows; an older editor's
 * repositoryKeys keep each saved row's branch and 主仓库 and keep its on-demand rows. */
export function nextRepositories(configuration: EnvironmentConfiguration, saved: Pick<EnvironmentRow, 'configuration' | 'repositories'> | null, input?: EnvironmentRepository[]) {
  if (input) return { repositories: input, repositoryKeys: input.filter(row => row.clone === 'start').map(row => row.key) }
  const repositoryKeys = [...new Set(configuration.repositoryKeys)]
  const repositories = environmentRepositoryRows({ configuration: { ...configuration, repositoryKeys }, repositories: saved ? environmentRepositoryRows(saved) : [] })
  return { repositories, repositoryKeys }
}
