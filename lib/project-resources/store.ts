import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { workspaceListChanged } from '@/lib/live/lists'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { withTaskWorkspace } from '@/lib/task-workspace'
import type { WorkspaceTransaction } from '@/lib/workspace-access'
import { ActionFailureError } from '@/lib/action-error'
import { isMachineSize } from '@/lib/cloud-computer/machine-pricing'
import { ENVIRONMENT_INSTRUCTIONS_MAX, portableEnvironmentDefinition, environmentConfiguration, environmentInstructionsScope, environmentShareInput, listProjectSetupVersionsInput, rollbackProjectSetupInput, type projectSetupScope, type EnvironmentInstructionsView, type EnvironmentScope, type ProjectSetupHistory, type ProjectSetupRecipe, repositoryBindingInput, saveEnvironmentInput, saveEnvironmentInstructionsInput, workspaceRepositoryPolicyInput, type EnvironmentConfiguration, type ProjectExecutionSnapshot } from './contracts'
import {
  actorId,
  admin,
  assertFrozenProjectExecution,
  assertProjectExecutionTarget,
  audit,
  environmentColumns,
  environmentManageableBy,
  environmentRepositoryRows,
  environmentVisibleTo,
  memberRole,
  nextRepositories,
  persistEnvironment,
  requireProjectResourceLease,
  resourceLock,
  resourceWriteLock,
  secretsFit,
  visibleEnvironment,
  withProjectResourceLease,
  type EnvironmentRow,
  type Reader,
} from './environment-persistence'

export {
  assertFrozenProjectExecution,
  assertProjectExecutionTarget,
  environmentManageableBy,
  environmentRepositoryRows,
  environmentVisibleTo,
  requireProjectResourceLease,
  resourceLock,
  resourceWriteLock,
  withProjectResourceLease,
  type EnvironmentRow,
}

/** Keep the Workspace Project row and its APP content policy locked during the
 * read. Missing and inaccessible Projects have one public result. Deprecated for one release:
 * only the read-only views of the retired Project bindings use it. */
async function withConfiguredProject<T>(reader: Reader, workspaceId: string, projectId: string,
  work: (tx: WorkspaceTransaction, project: { revision: number; archivedAt: Date | null }) => Promise<T>) {
  const { withResourceAccess } = await import('@/lib/resource-access/store')
  return withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    // Match the Project lifecycle writer: the APP policy is locked before
    // the source row. The surrounding Workspace transaction owns both uses.
    try {
      return await withResourceAccess(reader, { kind: 'project', id: projectId, workspaceId }, 'canReadContent', async () => {
        const project = (await tx.execute<{ revision: number; archivedAt: Date | null }>(sql`select revision,"archivedAt"
          from workspace_projects where id=${projectId} and "workspaceId"=${workspaceId} for share`)).rows[0]
        if (!project) throw new ActionFailureError('projectNotFound')
        return work(tx, project)
      })
    } catch (error) {
      if (error instanceof ActionFailureError && error.code === 'issueNotFound') throw new ActionFailureError('projectNotFound', undefined, undefined, { cause: error })
      throw error
    }
  })
}

type ProjectRepositoryBinding = z.output<typeof repositoryBindingInput>

async function projectRepositoryBindings(tx: WorkspaceTransaction, workspaceId: string, projectId: string) {
  const result = await tx.execute<ProjectRepositoryBinding>(sql`select "repositoryKey","baseBranch","environmentId","isPrimary" from workspace_project_repositories
    where "projectId"=${projectId} and "workspaceId"=${workspaceId} order by "repositoryKey"`)
  return result.rows
}

/** Workspace configuration stays tenant-scoped. Project bindings also require current Project content access. */
export async function listProjectResources(reader: Reader, workspaceId: string, projectId?: string) {
  const read = async (tx: WorkspaceTransaction) => {
    const policy = await tx.execute<{ mode: string; repositoryKeys: string[]; revision: number }>(sql`select mode,"repositoryKeys",revision from workspace_repository_policies where "workspaceId"=${workspaceId}`)
    // Someone else's personal environment is not listed, for administrators either.
    const environments = await tx.execute<EnvironmentRow>(sql`select ${environmentColumns} from workspace_environments
      where "workspaceId"=${workspaceId} and ${visibleEnvironment(actorId(reader))} order by name,id`)
    const repositories = projectId ? await projectRepositoryBindings(tx, workspaceId, projectId) : []
    const bindings = projectId ? await tx.execute(sql`select "environmentId","isDefault" from workspace_project_environments where "projectId"=${projectId} and "workspaceId"=${workspaceId} order by "environmentId"`) : { rows: [] }
    return { policy: policy.rows[0] ?? { mode: 'inherit', repositoryKeys: [], revision: 0 },
      environments: environments.rows.map(row => ({ ...row, repositories: environmentRepositoryRows(row) })),
      // Deprecated for one release: the retired Project bindings, read-only. Runs no longer use them.
      repositories, environmentBindings: bindings.rows }
  }
  return projectId ? withConfiguredProject(reader, workspaceId, projectId, read)
    : withTaskWorkspace(reader, workspaceId, (_workspace, tx) => read(tx))
}

/** Restricted + an empty list is an explicit deny-all policy; no row means inherit. */
export async function saveWorkspaceRepositoryPolicy(reader: Reader, raw: z.input<typeof workspaceRepositoryPolicyInput>) {
  const input = workspaceRepositoryPolicyInput.parse(raw)
  return withTaskWorkspace(reader, input.workspaceId, async (_workspace, tx) => {
    await admin(tx, reader, input.workspaceId)
    await resourceWriteLock(tx, input.workspaceId)
    const current = await tx.execute(sql`select revision from workspace_repository_policies where "workspaceId"=${input.workspaceId}`)
    if (Number(current.rows[0]?.revision ?? 0) !== input.revision) throw new ActionFailureError('projectResourceConflict')
    const revision = input.revision + 1
    const keys = [...new Set(input.repositoryKeys)].sort()
    await tx.execute(sql`insert into workspace_repository_policies("workspaceId",mode,"repositoryKeys",revision,"updatedBy")
      values(${input.workspaceId},${input.mode},${JSON.stringify(keys)}::jsonb,${revision},${actorId(reader)})
      on conflict("workspaceId") do update set mode=excluded.mode,"repositoryKeys"=excluded."repositoryKeys",revision=excluded.revision,"updatedBy"=excluded."updatedBy","updatedAt"=now()`)
    await audit(tx, reader, input.workspaceId, 'repository_policy.changed', null, { revision, mode: input.mode, repositoryCount: keys.length })
    return { revision }
  })
}

export async function saveEnvironment(reader: Reader, raw: z.input<typeof saveEnvironmentInput>) {
  const parsed = saveEnvironmentInput.safeParse(raw)
  if (!parsed.success) {
    const tooLong = parsed.error.issues.some(issue => issue.path[0] === 'instructions' && issue.message === 'personalInstructionsTooLong')
    throw new ActionFailureError(tooLong ? 'personalInstructionsTooLong' : 'validationGeneric')
  }
  const input = parsed.data
  const actor = actorId(reader)
  return withTaskWorkspace(reader, input.workspaceId, async (_workspace, tx) => {
    const role = await memberRole(tx, reader, input.workspaceId)
    if (!role) throw new ActionFailureError('workspaceAccessDenied')
    // A member makes personal environments only; shared ones stay with administrators (Alex, 2026-11-25).
    if (!input.id && (input.scope ?? 'workspace') === 'workspace' && role !== 'admin') throw new ActionFailureError('workspaceAccessDenied')
    await resourceWriteLock(tx, input.workspaceId)
    await secretsFit(input.workspaceId, input.configuration)
    const id = input.id ?? randomUUID()
    const current = await tx.execute<{ revision: number; configuration: Partial<EnvironmentConfiguration> | null; scope: EnvironmentScope; ownerId: string | null; repositories: unknown }>(
      sql`select revision,configuration,scope,"ownerId",repositories from workspace_environments where id=${id} and "workspaceId"=${input.workspaceId} for update`)
    const saved = current.rows[0]
    // Someone else's personal environment does not exist for this reader.
    if (input.id && (!saved || !environmentVisibleTo(saved, actor) || Number(saved.revision) !== input.revision)) throw new ActionFailureError('projectResourceConflict')
    if (saved && !environmentManageableBy(saved, actor, role)) throw new ActionFailureError('workspaceAccessDenied')
    // Scope changes only through share/unshare, which keep the owner and record who changed it.
    if (saved && input.scope && input.scope !== saved.scope) throw new ActionFailureError('validationGeneric')
    const existingConfig = saved?.configuration ?? null
    const revision = Number(current.rows[0]?.revision ?? 0) + 1
    // Preserve newer optional fields when an older editor submits a payload that omits them.
    // Callers clear startScript explicitly by passing an empty string.
    const nextStartScript = input.configuration.startScript === undefined
      ? (typeof existingConfig?.startScript === 'string' && existingConfig.startScript.trim() ? existingConfig.startScript.trim() : undefined)
      : (input.configuration.startScript.trim() || undefined)
    const nextNetworkAccess = input.configuration.networkAccess ?? existingConfig?.networkAccess ?? 'inherit'
    const selectedE2BSize = input.configuration.e2bMachineSize === undefined
      ? existingConfig?.e2bMachineSize : input.configuration.e2bMachineSize
    const configuration: EnvironmentConfiguration = {
      ...input.configuration,
      baseImage: portableEnvironmentDefinition(input.configuration).baseImage,
      ...(selectedE2BSize !== undefined ? { e2bMachineSize: selectedE2BSize } : {}),
      networkAccess: nextNetworkAccess,
      ...(nextStartScript ? { startScript: nextStartScript } : { startScript: undefined }),
      secretIds: [...new Set(input.configuration.secretIds)],
    }
    if (configuration.startScript === undefined) delete configuration.startScript
    const { repositories, repositoryKeys } = nextRepositories(input.configuration, saved
      ? { configuration: environmentConfiguration.safeParse(saved.configuration).data ?? environmentConfiguration.parse({}), repositories: saved.repositories } : null, input.repositories)
    configuration.repositoryKeys = repositoryKeys
    const scope = saved?.scope ?? input.scope ?? 'workspace'
    if (scope === 'workspace' && role !== 'admin' && configuration.setup) configuration.setup.approved = false
    await persistEnvironment(tx, reader, input.workspaceId, id, input.name, { configuration, repositories, revision, archivedAt: input.archived ? new Date() : null,
      defaultMachineSize: input.defaultMachineSize, instructions: input.instructions, scope, ownerId: saved ? saved.ownerId : scope === 'personal' ? actor : null })
    await audit(tx, reader, input.workspaceId, input.archived ? 'environment.archived' : 'environment.saved', id, { revision, ...(saved ? {} : { scope }) })
    await workspaceListChanged(tx, input.workspaceId, ['workspace_settings'])
    return { id, revision }
  })
}

/**
 * Share a personal environment with the workspace (its owner only: nobody else can see it), or take a shared one
 * back to 「仅我」 (its owner, or an administrator under the existing policy that administrators manage shared
 * environments; a shared environment with no owner goes to the administrator who takes it back). Idempotent; the
 * revision changes when sharing invalidates personal setup approval. Runs
 * by anyone but the owner are refused at their next admission once it is personal.
 */
export async function setEnvironmentScope(reader: Reader, raw: z.input<typeof environmentShareInput>, scope: EnvironmentScope) {
  const parsed = environmentShareInput.safeParse(raw)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { workspaceId, environmentId } = parsed.data
  const actor = actorId(reader)
  const result = await withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    const role = await memberRole(tx, reader, workspaceId)
    if (!role) throw new ActionFailureError('workspaceAccessDenied')
    await resourceWriteLock(tx, workspaceId)
    const { rows: [row] } = await tx.execute<{ scope: EnvironmentScope; ownerId: string | null; archivedAt: Date | null }>(sql`select scope,"ownerId","archivedAt"
      from workspace_environments where id=${environmentId} and "workspaceId"=${workspaceId} and ${visibleEnvironment(actor)} for update`)
    if (!row) throw new ActionFailureError('projectEnvironmentUnavailable')
    if (row.archivedAt) throw new ActionFailureError('projectArchived')
    if (row.scope === scope) return { id: environmentId, scope, ownerId: row.ownerId, changed: false }
    if (scope === 'workspace' ? row.ownerId !== actor : row.ownerId !== actor && role !== 'admin') throw new ActionFailureError('workspaceAccessDenied')
    const ownerId = row.ownerId ?? actor
    // A personal setup's approval covers its owner only. Sharing a runnable recipe requires a fresh workspace approval.
    const resetApproval = sql`${scope}='workspace' and configuration#>>'{setup,approved}'='true'`
    await tx.execute(sql`update workspace_environments set scope=${scope},"ownerId"=${ownerId},"updatedBy"=${actor},"updatedAt"=now(),
      configuration=case when ${resetApproval} then jsonb_set(configuration,'{setup,approved}','false') else configuration end,
      revision=revision+case when ${resetApproval} then 1 else 0 end
      where id=${environmentId} and "workspaceId"=${workspaceId}`)
    await audit(tx, reader, workspaceId, scope === 'workspace' ? 'environment.shared' : 'environment.unshared', environmentId, { ownerId })
    await workspaceListChanged(tx, workspaceId, ['workspace_settings'])
    return { id: environmentId, scope, ownerId, changed: true }
  })
  return { id: result.id, scope: result.scope, ownerId: result.ownerId }
}

export async function readEnvironmentInstructions(reader: Reader, raw: z.input<typeof environmentInstructionsScope>): Promise<EnvironmentInstructionsView> {
  const parsed = environmentInstructionsScope.safeParse(raw)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { workspaceId, environmentId } = parsed.data
  return withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    const [member] = await tx.select({ role: workspaceMembers.role }).from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, actorId(reader)), eq(workspaceMembers.status, 'active')))
    const { rows: [row] } = await tx.execute<{ id: string; name: string; instructions: string; revision: number; archivedAt: Date | null; scope: EnvironmentScope; ownerId: string | null }>(
      sql`select id,name,instructions,revision,"archivedAt",scope,"ownerId" from workspace_environments where id=${environmentId} and "workspaceId"=${workspaceId} and ${visibleEnvironment(actorId(reader))}`,
    )
    if (!row) throw new ActionFailureError('projectEnvironmentUnavailable')
    const instructions = row.instructions ?? ''
    return {
      workspaceId,
      environmentId: row.id,
      name: row.name,
      instructions,
      charCount: [...instructions].length,
      maxChars: ENVIRONMENT_INSTRUCTIONS_MAX,
      revision: Number(row.revision),
      archived: Boolean(row.archivedAt),
      canEdit: environmentManageableBy(row, actorId(reader), member?.role ?? null) && !row.archivedAt,
      source: instructions ? 'environment' : 'default',
    }
  })
}

export async function saveEnvironmentInstructions(reader: Reader, raw: unknown): Promise<EnvironmentInstructionsView> {
  const parsed = saveEnvironmentInstructionsInput.safeParse(raw)
  if (!parsed.success) {
    const tooLong = parsed.error.issues.some(issue => issue.path[0] === 'instructions' && issue.message === 'personalInstructionsTooLong')
    throw new ActionFailureError(tooLong ? 'personalInstructionsTooLong' : 'validationGeneric')
  }
  const input = parsed.data
  return withTaskWorkspace(reader, input.workspaceId, async (_workspace, tx) => {
    const role = await memberRole(tx, reader, input.workspaceId)
    if (!role) throw new ActionFailureError('workspaceAccessDenied')
    await resourceWriteLock(tx, input.workspaceId)
    const { rows: [current] } = await tx.execute<{ id: string; name: string; revision: number; archivedAt: Date | null; scope: EnvironmentScope; ownerId: string | null }>(
      sql`select id,name,revision,"archivedAt",scope,"ownerId" from workspace_environments where id=${input.environmentId} and "workspaceId"=${input.workspaceId} and ${visibleEnvironment(actorId(reader))} for update`,
    )
    if (!current) throw new ActionFailureError('projectEnvironmentUnavailable')
    if (!environmentManageableBy(current, actorId(reader), role)) throw new ActionFailureError('workspaceAccessDenied')
    if (current.archivedAt) throw new ActionFailureError('projectArchived')
    if (input.revision !== undefined && Number(current.revision) !== input.revision) throw new ActionFailureError('projectResourceConflict')
    const revision = Number(current.revision) + 1
    await tx.execute(sql`update workspace_environments set instructions=${input.instructions},revision=${revision},"updatedBy"=${actorId(reader)},"updatedAt"=now()
      where id=${input.environmentId} and "workspaceId"=${input.workspaceId}`)
    await audit(tx, reader, input.workspaceId, 'environment.instructions_saved', input.environmentId, { revision, charCount: [...input.instructions].length })
    await workspaceListChanged(tx, input.workspaceId, ['workspace_settings'])
    return {
      workspaceId: input.workspaceId,
      environmentId: input.environmentId,
      name: current.name,
      instructions: input.instructions,
      charCount: [...input.instructions].length,
      maxChars: ENVIRONMENT_INSTRUCTIONS_MAX,
      revision,
      archived: false,
      canEdit: true,
      source: input.instructions ? 'environment' : 'default',
    }
  })
}

/**
 * The Environment a new Bot works in when the workspace has none (lib/bot-environment.ts):
 * any active member may make it, through the same lock, setup history and audit
 * as saveEnvironment. Under the write lock an Environment made meanwhile wins,
 * so two Bots created at once never make two.
 */
export async function ensureBotEnvironment(reader: Reader, workspaceId: string, name: string, repositoryKeys: string[]): Promise<string> {
  const configuration = environmentConfiguration.parse({ repositoryKeys: [...new Set(repositoryKeys)] })
  return withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    await resourceWriteLock(tx, workspaceId)
    // A Bot works for the whole workspace: only a shared environment can be its default.
    const { rows: [existing] } = await tx.execute<{ id: string }>(sql`select id from workspace_environments where "workspaceId"=${workspaceId} and "archivedAt" is null and scope='workspace' order by "createdAt",id limit 1`)
    if (existing) return existing.id
    const id = randomUUID()
    await persistEnvironment(tx, reader, workspaceId, id, name, { configuration, repositories: environmentRepositoryRows({ configuration, repositories: [] }), revision: 1, archivedAt: null })
    await audit(tx, reader, workspaceId, 'environment.saved', id, { revision: 1, source: 'bot' })
    await workspaceListChanged(tx, workspaceId, ['workspace_settings'])
    return id
  })
}

/** Whether the reader may use this live Environment: a shared one, or their own personal one.
 * `shared`: a workspace-wide user (a Bot) may bind only a shared one. */
export async function readableEnvironment(reader: Reader, workspaceId: string, environmentId: string, options: { shared?: boolean } = {}): Promise<boolean> {
  return withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    const { rowCount } = await tx.execute(sql`select 1 from workspace_environments where id=${environmentId} and "workspaceId"=${workspaceId} and "archivedAt" is null
      and ${options.shared ? sql`scope='workspace'` : visibleEnvironment(actorId(reader))}`)
    return Boolean(rowCount)
  })
}

type SetupScope = z.infer<typeof projectSetupScope>
/** Setup history belongs to the environment (the retired Project scope is ignored): a reader sees the
 * environments they can see, and a restore needs the same right as editing the environment. */
async function withEnvironmentSetup<T>(reader: Reader, scope: SetupScope, write: boolean, work: (tx: WorkspaceTransaction, environment: EnvironmentRow, impact: { projects: number; tasks: number }, bindingSnapshot: string) => Promise<T>) {
  const { workspaceId, environmentId } = scope
  const actor = actorId(reader)
  return withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
    const role = await memberRole(tx, reader, workspaceId)
    if (!role) throw new ActionFailureError('workspaceAccessDenied')
    if (write) await resourceWriteLock(tx, workspaceId)
    else {
      await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('mikka-team-relations',0))`)
      await resourceLock(tx, workspaceId, false)
    }
    const environment = (await tx.execute<EnvironmentRow>(sql`select ${environmentColumns} from workspace_environments
      where id=${environmentId} and "workspaceId"=${workspaceId} and "archivedAt" is null and ${visibleEnvironment(actor)}`)).rows[0]
    if (!environment) throw new ActionFailureError('projectEnvironmentUnavailable')
    if (write && !environmentManageableBy(environment, actor, role)) throw new ActionFailureError('workspaceAccessDenied')
    const { rows: [counts] } = await tx.execute<{ projects: number; tasks: number; taskSet: string | null }>(sql`select
      (select count(*)::int from (select "projectId" from workspace_project_environments where "workspaceId"=${workspaceId} and "environmentId"=${environmentId}
        union select "projectId" from workspace_project_repositories where "workspaceId"=${workspaceId} and "environmentId"=${environmentId}) bound) as projects,
      count(*)::int as tasks, md5(string_agg("issueId"::text,',' order by "issueId")) as "taskSet"
      from workspace_task_environments where "workspaceId"=${workspaceId} and "environmentId"=${environmentId}`)
    // The restore confirmation names who it reaches; a change in that reach makes the confirmation stale.
    const snapshot = createHash('sha256').update(JSON.stringify([workspaceId, environmentId, environment.scope, environment.ownerId, counts.taskSet])).digest('hex')
    return work(tx, environment, counts, snapshot)
  })
}

export async function listProjectSetupVersions(reader: Reader, raw: z.input<typeof listProjectSetupVersionsInput>): Promise<ProjectSetupHistory> {
  const input = listProjectSetupVersionsInput.parse(raw)
  return withEnvironmentSetup(reader, input, false, async (tx, environment, impact, bindingSnapshot) => {
    const page = await tx.execute<{ revision: number; recordedAt: Date | string; recipe: ProjectSetupRecipe | null }>(sql`
      select revision,"recordedAt",recipe from workspace_environment_setup_versions where "workspaceId"=${input.workspaceId}
      and "environmentId"=${input.environmentId} ${input.before ? sql`and revision < ${input.before}` : sql``} order by revision desc limit 31`)
    const versions = page.rows.slice(0, 30).map(row => ({ ...row, recordedAt: new Date(row.recordedAt).toISOString() }))
    return { revision: environment.revision, bindingSnapshot, totalProjects: impact.projects, totalTasks: impact.tasks, versions, before: page.rows.length > 30 ? versions.at(-1)!.revision : null }
  })
}

export async function rollbackProjectSetup(reader: Reader, raw: z.input<typeof rollbackProjectSetupInput>) {
  const input = rollbackProjectSetupInput.parse(raw)
  return withEnvironmentSetup(reader, input, true, async (tx, environment, _impact, snapshot) => {
    if (environment.revision !== input.revision || snapshot !== input.bindingSnapshot) throw new ActionFailureError('projectResourceConflict')
    const historical = (await tx.execute<{ recipe: ProjectSetupRecipe | null }>(sql`select recipe from workspace_environment_setup_versions
      where "workspaceId"=${input.workspaceId} and "environmentId"=${environment.id} and revision=${input.version}`)).rows[0]
    if (!historical) throw new ActionFailureError('projectEnvironmentUnavailable')
    const { setup: _previous, ...current } = environment.configuration
    const configuration = environmentConfiguration.parse({ ...current, ...(historical.recipe ? { setup: { ...historical.recipe, approved: true } } : {}) })
    const revision = environment.revision + 1
    await persistEnvironment(tx, reader, input.workspaceId, environment.id, environment.name, { configuration, repositories: environmentRepositoryRows(environment), revision, archivedAt: null })
    await audit(tx, reader, input.workspaceId, 'environment.setup_restored', environment.id, { ...(input.projectId ? { projectId: input.projectId } : {}), fromRevision: input.version, revision })
    await workspaceListChanged(tx, input.workspaceId, ['workspace_settings'])
    return { id: environment.id, revision }
  })
}

/** `environmentId`: an Environment the run's request chose (or an existing Thread's immutable Environment; `null` pins no Environment), used instead of the task's 「环境」. */
export type ProjectExecutionInput = {
  userId: string; workspaceId: string; issueId: string | null; repositoryKey: string | null
  baseBranch: string | null; runtime: 'local' | 'cloud'; harness: string
  environmentId?: string | null; preserveChosen?: boolean; botId?: string | null
  /** baseBranch comes from the existing execution, not a new repository selection. */
  frozenCheckout?: boolean
}

/** Hold current membership and policy through the caller's Run transaction. Existing
 * GitHub/device authorization remains mandatory at that caller; an environment grants none.
 *
 * A frozen pin takes precedence. A new Bot thread uses its bound environment
 * before considering the task's recommendation. A
 * personal one admits only its owner's runs. The workspace repository policy is the only repository gate: a
 * repository outside the environment is admitted by it and cloned on demand, recorded on the run as
 * `repositoryClone: 'demand'`. The environment's row for the repository supplies its base branch. */
export async function withProjectExecution<T>(input: ProjectExecutionInput, operation: (snapshot: ProjectExecutionSnapshot) => Promise<T>, requireExisting = false): Promise<T> {
  return withProjectResourceLease(input.userId, input.workspaceId, async tx => {
    const policy = await tx.execute<{ mode: string; repositoryKeys: string[]; revision: number }>(sql`select mode,"repositoryKeys",revision from workspace_repository_policies where "workspaceId"=${input.workspaceId}`)
    if (policy.rows[0]?.mode === 'restricted' && input.repositoryKey && !policy.rows[0].repositoryKeys.includes(input.repositoryKey)) throw new ActionFailureError('projectRepositoryDenied')
    // The Project stays the task's container until its removal; it no longer selects repositories or environments.
    const project = await tx.execute<{ id: string; revision: number; archivedAt: Date | null }>(sql`select p.id,p.revision,p."archivedAt" from workspace_project_tasks t join workspace_projects p on p.id=t."projectId" and p."workspaceId"=t."workspaceId" where t."issueId"=${input.issueId} and t."workspaceId"=${input.workspaceId}`)
    const selected = project.rows[0]
    if (selected?.archivedAt) throw new ActionFailureError('projectArchived')
    const { rows: [taskSettings] } = await tx.execute<{ environmentId: string | null; legacyBranch: string | null }>(sql`select
      (select "environmentId" from workspace_task_environments where "issueId"=${input.issueId} and "workspaceId"=${input.workspaceId}) as "environmentId",
      (select "baseBranch" from workspace_task_legacy_repository_branches where "workspaceId"=${input.workspaceId}
        and "issueId"=${input.issueId} and "repositoryKey"=${input.repositoryKey}) as "legacyBranch"`)
    const bot = input.environmentId === undefined && input.botId ? (await db.execute<{ environmentId: string | null }>(sql`
      select "environmentId" from bots where id=${input.botId} and "workspaceId"=${input.workspaceId}
      and "ownerId"=${input.userId} and "archivedAt" is null`)).rows[0] : null
    const environmentId = input.environmentId !== undefined ? input.environmentId : bot?.environmentId ?? taskSettings.environmentId
    const selectedId = input.environmentId !== undefined ? input.environmentId : taskSettings.environmentId
    let baseBranch = input.baseBranch
    let repositoryClone: ProjectExecutionSnapshot['repositoryClone'] = null
    let environment: ProjectExecutionSnapshot['environment'] = null
    if (environmentId) {
      const rows = await tx.execute<EnvironmentRow>(sql`select ${environmentColumns} from workspace_environments where id=${environmentId} and "workspaceId"=${input.workspaceId} and "archivedAt" is null`)
      const row = rows.rows[0]
      // Someone else's personal environment does not exist for this run.
      if (!row || !environmentVisibleTo(row, input.userId) || (environmentId !== selectedId && row.scope !== 'workspace')) throw new ActionFailureError('projectEnvironmentUnavailable')
      const parsed = environmentConfiguration.safeParse(row.configuration)
      if (!parsed.success) throw new ActionFailureError('projectEnvironmentUnavailable')
      const config = parsed.data
      if ((config.runtime !== 'any' && config.runtime !== input.runtime) || (config.harness !== 'any' && config.harness !== input.harness)) throw new ActionFailureError('projectEnvironmentUnavailable')
      await secretsFit(input.workspaceId, config, input.repositoryKey)
      const repositories = environmentRepositoryRows({ configuration: config, repositories: row.repositories })
      if (policy.rows[0]?.mode === 'restricted' && repositories.some(repo => repo.clone === 'start'
        && !policy.rows[0].repositoryKeys.includes(repo.key))) throw new ActionFailureError('projectRepositoryDenied')
      const configured = input.repositoryKey ? repositories.find(item => item.key === input.repositoryKey) : undefined
      if (input.repositoryKey) repositoryClone = configured?.clone ?? 'demand'
      baseBranch = configured ? configured.baseBranch : input.baseBranch
      environment = { id: row.id, revision: row.revision, name: row.name, ...config, scope: row.scope, repositories, ...(input.environmentId && input.preserveChosen !== false ? { chosen: true as const } : {}),
        ...(isMachineSize(row.defaultMachineSize) ? { defaultMachineSize: row.defaultMachineSize } : {}) }
    }
    // A fresh checkout can use a migrated task branch. On retry or claim, it
    // only applies if that was the branch frozen for this execution.
    const migratedBranch = taskSettings.legacyBranch
    if (!environment?.chosen && migratedBranch && (!input.frozenCheckout || input.baseBranch === migratedBranch)) {
      baseBranch = migratedBranch
    }
    return operation({ version: 1, workspaceId: input.workspaceId, projectId: selected?.id ?? null, projectRevision: selected?.revision ?? null, policyRevision: policy.rows[0]?.revision ?? 0,
      repositoryKey: input.repositoryKey, baseBranch, ...(repositoryClone ? { repositoryClone } : {}), environment })
  }, requireExisting)
}
