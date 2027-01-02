'use server'

import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { daemonTestMode, normalizeRepository } from '@mikka/protocol/repository'
import { requireUser } from '@/lib/issue-access'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { readProjectAccess } from '@/lib/project-access'
import { db } from '@/lib/db'
import { deviceRepos, githubRepositoryInstallations } from '@/lib/db/schema'
import { workspaceSecrets } from '@/lib/db/secrets-schema'
import { memberRole } from '@/lib/project-resources/environment-persistence'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { environmentManageableBy, listProjectResources } from '@/lib/project-resources/store'
import { projectRepositoryKey, type EnvironmentConfiguration, type EnvironmentNetworkAccess, type EnvironmentRepository, type EnvironmentScope, type taskEnvironmentInput, type taskEnvironmentsInput } from '@/lib/project-resources/contracts'
import { runAction } from '@/lib/action-error'
import type { z } from 'zod'
import { isMachineSize, type MachineSize } from '@/lib/cloud-computer/machine-pricing'
import { e2bMachineOptions, type E2BComputeSpec } from '@/lib/cloud-computer/e2b-template-pricing'
import { isCloudEdition } from '@/lib/edition'
import type { CloudTemplateKind } from '@/lib/cloud-template-models'
import type { SecretDelivery } from '@/lib/secrets/delivery'
import { runtimeEnv } from '@/lib/env/server'

export type EnvironmentView = { id: string; name: string; revision: number; configuration: EnvironmentConfiguration & { networkAccess: EnvironmentNetworkAccess }; instructions?: string; archived: boolean; defaultMachineSize: MachineSize | null
  /** 'personal' (「仅我」) is listed only for its owner; 'workspace' is shared. */
  scope: EnvironmentScope
  /** The owner of a personal environment, or the member who shared it; null for a shared one made by an administrator. */
  ownerId: string | null
  /** Every repository row: cloned at start (configuration.repositoryKeys) or on demand, with base branch and 主仓库. */
  repositories: EnvironmentRepository[]
  /** Edit, archive, restore its setup. */
  canEdit: boolean
  /** Share with the workspace (its owner, while personal). */
  canShare: boolean
  /** Take back to 「仅我」 (its owner or an administrator, while shared). */
  canUnshare: boolean }
/** Deprecated for one release: the retired Project default-environment bindings, read-only. */
export type EnvironmentProject = { id: string; name: string; revision: number; environmentId: string | null; canEditProperties: boolean }
export type EnvironmentAvailableRepository = { key: string; label: string }
export type EnvironmentAvailableSecret = {
  id: string
  name: string
  scopeType: 'workspace' | 'repository'
  scopeRef: string
  delivery: SecretDelivery
}
export type EnvironmentsView = {
  environments: EnvironmentView[]
  /** Deprecated for one release (see EnvironmentProject). */
  projects: EnvironmentProject[]
  /** Create shared environments (administrators). */
  canManage: boolean
  /** Create personal 「仅我」 environments (every active member). */
  canCreatePersonal: boolean
  availableRepositories: EnvironmentAvailableRepository[]
  availableSecrets: EnvironmentAvailableSecret[]
  e2bMachineOptions?: (E2BComputeSpec & { kind: CloudTemplateKind })[]
}

function repositoryLabel(key: string): string {
  const parts = key.split('/')
  return parts.length >= 4 ? `${parts[2]}/${parts[3]}` : key
}

/** The editor and admission use the same Workspace environments and Project bindings. */
export async function listEnvironments(workspaceId?: string): Promise<EnvironmentsView> {
  const user = await requireUser()
  const context = await loadWorkspaceContext(workspaceId, user)
  return withTaskWorkspace(user, context.workspace.id, async (_workspace, tx) => {
    const [resources, access] = await Promise.all([
      listProjectResources(user, context.workspace.id),
      readProjectAccess(user, context.workspace.id),
    ])
    const permissions = new Map(access.map(row => [row.id, row.canEditProperties]))
    const [projects, secretRows, githubRows, deviceRepoRows, role] = await Promise.all([
      // The compatibility view needs only active projects and bindings, never task or member lists.
      permissions.size ? tx.execute<{ id: string; name: string; revision: number; environmentId: string | null; keys: string[] }>(sql`
        select p.id,p.name,p.revision,e."environmentId",
          array(select r."repositoryKey" from workspace_project_repositories r
            where r."workspaceId"=p."workspaceId" and r."projectId"=p.id) as keys
        from workspace_projects p left join workspace_project_environments e
          on e."workspaceId"=p."workspaceId" and e."projectId"=p.id and e."isDefault"
        where p."workspaceId"=${context.workspace.id} and p."archivedAt" is null and p.id=any(${sql.param([...permissions.keys()])}::uuid[])`) : { rows: [] },
      // Secret metadata only (never ciphertext/iv/values): members and admins may list workspace secrets per lib/secrets/permissions.ts.
      db.select({
        id: workspaceSecrets.id,
        name: workspaceSecrets.name,
        scopeType: workspaceSecrets.scopeType,
        scopeRef: workspaceSecrets.scopeRef,
        delivery: workspaceSecrets.delivery,
      })
        .from(workspaceSecrets)
        .where(and(
          eq(workspaceSecrets.workspaceId, context.workspace.id),
          eq(workspaceSecrets.kind, 'secret'),
          inArray(workspaceSecrets.scopeType, ['workspace', 'repository']),
        ))
        .orderBy(asc(workspaceSecrets.name), asc(workspaceSecrets.scopeType), asc(workspaceSecrets.scopeRef)),
      db.select({ remoteKey: githubRepositoryInstallations.remoteKey })
        .from(githubRepositoryInstallations)
        .where(eq(githubRepositoryInstallations.userId, user.id)),
      db.select({ repoPath: deviceRepos.repoPath, remoteUrl: deviceRepos.remoteUrl })
        .from(deviceRepos)
        .where(eq(deviceRepos.userId, user.id)),
      // The context can predate a role change. Membership is now locked; expose
      // management only from the role that remains authoritative for this read.
      memberRole(tx, user, context.workspace.id),
    ])
    const policyKeys = Array.isArray(resources.policy.repositoryKeys) ? resources.policy.repositoryKeys : []
    const restrictedAllowlist = resources.policy.mode === 'restricted' ? new Set(policyKeys) : null
    const normalizeOptions = { allowFile: daemonTestMode(runtimeEnv()) }
    const deviceRepoKeys = deviceRepoRows.flatMap(row => {
      if (row.repoPath.startsWith('v2/')) return [row.repoPath]
      if (!row.remoteUrl) return []
      try {
        return [normalizeRepository(row.remoteUrl, normalizeOptions).key]
      } catch (error) {
        console.warn('[environments] Skipping device repository with unparseable remoteUrl', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        })
        return []
      }
    })
    const candidateKeys = new Set<string>()
    for (const rawKey of [
      ...policyKeys,
      ...resources.environments.flatMap(env => [...(env.configuration.repositoryKeys ?? []), ...env.repositories.map(row => row.key)]),
      ...projects.rows.flatMap(row => row.keys),
      ...githubRows.map(row => row.remoteKey),
      ...deviceRepoKeys,
    ]) {
      const parsed = projectRepositoryKey.safeParse(rawKey)
      if (!parsed.success) continue
      if (restrictedAllowlist && !restrictedAllowlist.has(parsed.data)) continue
      candidateKeys.add(parsed.data)
    }
    const availableRepositories: EnvironmentAvailableRepository[] = [...candidateKeys]
      .sort((a, b) => a.localeCompare(b))
      .map(key => ({ key, label: repositoryLabel(key) }))
    const availableSecrets: EnvironmentAvailableSecret[] = secretRows.map(row => ({
      id: row.id,
      name: row.name,
      scopeType: row.scopeType as 'workspace' | 'repository',
      scopeRef: row.scopeRef,
      delivery: row.delivery ?? { mode: 'protected' },
    }))
    return {
      environments: resources.environments.map(({ id, name, revision, configuration, instructions, archivedAt, defaultMachineSize, scope, ownerId, repositories }) => {
        const canEdit = environmentManageableBy({ scope, ownerId }, user.id, role)
        return {
          id,
          name,
          revision,
          configuration: { ...configuration, networkAccess: configuration.networkAccess ?? 'inherit' },
          instructions: instructions ?? '',
          archived: Boolean(archivedAt),
          defaultMachineSize: isMachineSize(defaultMachineSize) ? defaultMachineSize : null,
          scope,
          ownerId,
          repositories,
          canEdit,
          canShare: Boolean(role) && !archivedAt && scope === 'personal' && ownerId === user.id,
          canUnshare: Boolean(role) && !archivedAt && scope === 'workspace' && (ownerId === user.id || role === 'admin'),
        }
      }),
      projects: projects.rows.map(({ id, name, revision, environmentId }) => ({ id, name, revision, canEditProperties: permissions.get(id) === true, environmentId })),
      canManage: role === 'admin',
      canCreatePersonal: Boolean(role),
      availableRepositories,
      availableSecrets,
      ...(isCloudEdition() ? { e2bMachineOptions: e2bMachineOptions() } : {}),
    }
  })
}

/** Set or clear a task's 「环境」 (replaces its Project's default environment). */
export async function setTaskEnvironment(input: z.input<typeof taskEnvironmentInput>) {
  const { setTaskEnvironment } = await import('@/lib/project-resources/task-environment')
  return runAction(async () => setTaskEnvironment(await requireUser(), input))
}

/** The 「环境」 of up to 200 tasks the reader can see. */
export async function listTaskEnvironments(input: z.input<typeof taskEnvironmentsInput>) {
  const { readTaskEnvironments } = await import('@/lib/project-resources/task-environment')
  return runAction(async () => ({ tasks: await readTaskEnvironments(await requireUser(), input) }))
}

export async function getEnvironmentSnapshot(input: import('@/lib/project-resources/environment-snapshot-contract').SnapshotInput) {
  const { readEnvironmentSnapshot } = await import('@/lib/project-resources/environment-snapshots')
  return runAction(async () => {
    const user = await requireUser()
    const { selectTaskProvider } = await import('@/lib/cloud-computer/task-provider-admission')
    const provider = input.provider ?? (await selectTaskProvider({ userId: user.id, workspaceId: input.workspaceId }, false)).provider
    return readEnvironmentSnapshot(user, { ...input, provider })
  })
}

export async function buildEnvironmentSnapshot(input: import('@/lib/project-resources/environment-snapshot-contract').SnapshotInput) {
  const { requestEnvironmentSnapshot } = await import('@/lib/project-resources/environment-snapshots')
  return runAction(async () => requestEnvironmentSnapshot(await requireUser(), input))
}
