import 'server-only'
import type { PoolClient } from 'pg'
import { Sandbox } from 'e2b'
import { isCloudEdition } from '@/lib/edition'
import { createPrepaidE2B, releaseInterruptedE2BCreation, E2B_TIMEOUT_REQUEST_BUDGET_MS, e2bCreationTimeout, verifyE2BAllocation,
  prepareE2BProviderTime, isLegacyE2BThreadAllocation, recordE2BComputeSnapshot, e2bSnapshotCompute } from './e2b-compute-billing'
import { bindE2BResource, e2bCreateAccount, e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { environmentSnapshotScope, withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { E2BKeyError } from '@/lib/secrets/flag'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'
import { e2bApiOptions, findUniqueE2bSandbox, isE2bSandboxGone, type E2bCreatedSandbox, type E2bProviderInfo } from './machine-types'

const options = (apiKey: string) => e2bApiOptions(apiKey, { requestTimeoutMs: 15_000 })
const resourceOpts = async (ownerId: string, kind: 'operation' | 'sandbox' | 'snapshot', id: string) => {
  const account = await e2bResourceAccount(ownerId, kind, id)
  return { account, prepared: options(account.apiKey) }
}

export type ThreadProviderInfo = E2bProviderInfo
type ThreadSnapshotInfo = { snapshotId: string; names: string[] }

export const threadSnapshotsEnabled = (env: EnvMap = runtimeEnv()): boolean => env.MIKKA_THREAD_SNAPSHOTS === '1'
export const threadSnapshotName = (runId: string): string => `mikka-thread-${runId.replaceAll('-', '')}`

const snapshotIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
const filesystemSnapshotUnavailable = (error: unknown) =>
  /snapshot_filesystem_only_(disabled|unsupported_node)/.test(error instanceof Error ? error.message : '')

export const threadLifecycleProvider = {
  async findCreated(runId: string, workspaceId: string, operationId: string, ownerId: string): Promise<E2bCreatedSandbox | null> {
    if (await releaseInterruptedE2BCreation(ownerId, operationId)) return null
    const { account, prepared } = await resourceOpts(ownerId, 'operation', operationId)
    const lookup = await findUniqueE2bSandbox(
      { application: 'mikka-thread', workspaceId, runId, operationId }, prepared,
      () => new Error('Thread allocation identity unavailable'),
    )
    if (lookup.kind === 'missing') return null
    const item = lookup.sandbox
    let state: 'running' | 'paused' = item.state
    if (await isLegacyE2BThreadAllocation(ownerId, workspaceId, runId, operationId, account.scope, item)) {
      if (state === 'running') {
        if (!await Sandbox.pause(item.sandboxId, { ...prepared, retries: 0 }))
          throw new E2BKeyError('e2b_unavailable', 'Historical thread pause was not confirmed')
        state = 'paused'
      }
    } else await verifyE2BAllocation(ownerId, operationId, item.sandboxId, prepared, item)
    await bindE2BResource(ownerId, 'sandbox', item.sandboxId, account.scope)
    return state === 'paused'
      ? { sandboxId: item.sandboxId, state: 'paused', startedAt: item.startedAt.getTime(), endAt: null }
      : { sandboxId: item.sandboxId, state: 'running', startedAt: item.startedAt.getTime(), endAt: item.endAt.getTime() }
  },
  async info(sandboxId: string, ownerId: string): Promise<ThreadProviderInfo> {
    try {
      const info = await Sandbox.getInfo(sandboxId, (await resourceOpts(ownerId, 'sandbox', sandboxId)).prepared)
      return info.state === 'paused' ? { state: 'paused', endAt: null } : { state: 'running', endAt: info.endAt.getTime() }
    } catch (error) {
      if (isE2bSandboxGone(error)) return { state: 'missing', endAt: null }
      throw error
    }
  },
  async prepareKeepAlive(sandboxId: string, ownerId: string, timeoutMs: number, renew = true) {
    const { account, prepared } = await resourceOpts(ownerId, 'sandbox', sandboxId)
    const intent = await prepareE2BProviderTime(ownerId, sandboxId, timeoutMs, {
      providerScope: account.scope,
      inspect: () => withE2BErrors(ownerId, false, () => Sandbox.getInfo(sandboxId, prepared)),
    }, renew)
    return {
      begin: intent.begin,
      async apply(client: Pick<PoolClient, 'query'>) {
        const applied = await intent.apply(client, duration => Sandbox.setTimeout(sandboxId, duration, {
          ...prepared, requestTimeoutMs: E2B_TIMEOUT_REQUEST_BUDGET_MS, retries: 0,
        }))
        return applied?.deadline ?? null
      },
      cancel: intent.cancel,
    }
  },
  async createSnapshot(sandboxId: string, ownerId: string, name: string): Promise<ThreadSnapshotInfo> {
    const { account, prepared } = await resourceOpts(ownerId, 'sandbox', sandboxId)
    let info
    try {
      info = await withE2BErrors(ownerId, false, () => Sandbox.createSnapshot(sandboxId, { ...prepared, name, mode: 'filesystem' }))
    } catch (error) {
      if (!filesystemSnapshotUnavailable(error)) throw error
      info = await withE2BErrors(ownerId, false, () => Sandbox.createSnapshot(sandboxId, { ...prepared, name }))
    }
    await bindE2BResource(ownerId, 'snapshot', info.snapshotId, account.scope)
    await recordE2BComputeSnapshot(ownerId, sandboxId, info.snapshotId)
    return { snapshotId: info.snapshotId, names: info.names }
  },
  async listSnapshots(sandboxId: string, ownerId: string, name: string): Promise<ThreadSnapshotInfo[]> {
    const { account, prepared } = await resourceOpts(ownerId, 'sandbox', sandboxId)
    const pages = Sandbox.listSnapshots({ ...prepared, sandboxId, name }), rows: ThreadSnapshotInfo[] = []
    while (pages.hasNext) rows.push(...(await pages.nextItems(prepared)).map(item => ({ snapshotId: item.snapshotId, names: item.names })))
    for (const row of rows) {
      await bindE2BResource(ownerId, 'snapshot', row.snapshotId, account.scope)
      await recordE2BComputeSnapshot(ownerId, sandboxId, row.snapshotId)
    }
    return rows
  },
  async deleteSnapshot(snapshotId: string, ownerId: string): Promise<boolean> {
    const { prepared } = await resourceOpts(ownerId, 'snapshot', snapshotId)
    return withE2BErrors(ownerId, false, () => Sandbox.deleteSnapshot(snapshotId, prepared))
  },
  async createFromSnapshot(snapshotId: string, operationId: string, metadata: Record<string, string>, ownerId: string, environmentTemplate?: string) {
    if (!snapshotIdPattern.test(snapshotId)) throw new Error('Thread filesystem snapshot unavailable')
    const scope = environmentTemplate ? environmentSnapshotScope() : (await e2bResourceAccount(ownerId, 'snapshot', snapshotId)).scope
    const account = await e2bCreateAccount(ownerId, operationId, scope)
    const saved = !environmentTemplate && isCloudEdition() ? await e2bSnapshotCompute(ownerId, snapshotId, scope) : null
    if (!environmentTemplate && isCloudEdition() && !saved) throw new E2BKeyError('e2b_template_unavailable', 'E2B snapshot has no verified compute record')
    const timeoutMs = await e2bCreationTimeout(ownerId, account.scope, operationId, environmentTemplate ?? saved?.templateId ?? '',
      { workspaceId: metadata.workspaceId, runId: metadata.runId }, 15 * 60_000, saved?.price)
    const prepared = options(account.apiKey)
    const sandbox = await createPrepaidE2B(ownerId, operationId, () => withE2BErrors(ownerId, false, () => Sandbox.create(snapshotId, {
      ...prepared, retries: 0, idempotencyKey: operationId, timeoutMs, metadata,
      lifecycle: { onTimeout: 'pause', autoResume: false },
    })))
    await verifyE2BAllocation(ownerId, operationId, sandbox.sandboxId, prepared)
    await bindE2BResource(ownerId, 'sandbox', sandbox.sandboxId, account.scope)
    return sandbox
  },
}
