import 'server-only'
import { z } from 'zod'
import { daemonTestMode, normalizeRepository, remoteKey, type Repository } from '@mikka/protocol/repository'
import type { PoolClient } from 'pg'
import { pool } from '@/lib/db'
import type { deviceRepos } from '@/lib/db/schema'
import { connectForCommitEffects } from '@/lib/db/commit-effects'
import { WorkspaceError } from '@/lib/workspace-access'
import type { EnterprisePrincipal } from '@/lib/enterprise/principal'
import { ActionFailureError } from '@/lib/action-error'
import { ownerListChanged } from '@/lib/live/lists'
import { runtimeEnv } from '@/lib/env/server'
import { safeErrorSummary } from '@/lib/primitives/cleanup'
import {
  patchDeviceRepositoryInput,
  upsertDeviceRepositoryInput,
  type PatchDeviceRepositoryInput,
  type DeviceRepositoryItem,
  type DeviceRepositoryListView,
  type DeviceRepositorySetupInput,
} from './device-policy-contract'

export interface DevicePolicyActor {
  userId: string
  tokenWorkspaceId?: string | null
  principal?: EnterprisePrincipal
}

type StoredSetupRecipe = Partial<DeviceRepositorySetupInput>
type DeviceRepoRow = Omit<typeof deviceRepos.$inferSelect, 'userId'> & {
  setup?: StoredSetupRecipe | null
}

export function parseDeviceUuid(deviceId: string): string {
  const parsed = z.uuid().safeParse(deviceId)
  if (!parsed.success) throw new ActionFailureError('deviceNotFound')
  return parsed.data
}

function normalizeRepositoryInput(raw: string) {
  const trimmed = raw.trim()
  const canonicalGithub = /^v2\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(trimmed)
  try {
    return normalizeRepository(canonicalGithub ? canonicalGithub[1]! : trimmed, {
      allowFile: daemonTestMode(runtimeEnv()),
    })
  } catch (error) {
    throw new ActionFailureError('repoPathInvalid', undefined, undefined, { cause: error })
  }
}

async function assertDeviceOwner(
  client: PoolClient,
  actor: DevicePolicyActor,
  deviceId: string,
  lockMode: 'SHARE' | 'UPDATE',
) {
  if (actor.tokenWorkspaceId) throw new WorkspaceError('workspaceAccessDenied')
  const { rows: [device] } = await client.query<{ id: string; ownerId: string }>(
    `SELECT id, "ownerId" FROM devices WHERE id=$1 AND "removedAt" IS NULL FOR ${lockMode}`,
    [deviceId],
  )
  if (!device) throw new ActionFailureError('deviceNotFound')
  if (device.ownerId !== actor.userId) throw new WorkspaceError('workspaceAccessDenied')
}

function toDeviceRepositorySetup(raw: StoredSetupRecipe | null | undefined): DeviceRepositoryItem['setup'] {
  if (!raw || typeof raw !== 'object') return null
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command : null
  const copyFiles = Array.isArray(raw.copyFiles) ? raw.copyFiles.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
  if (!command && copyFiles.length === 0) return null
  return { command, copyFiles, approved: raw.approved === true }
}

function normalizeSetupForStorage(input: DeviceRepositorySetupInput | null): DeviceRepositorySetupInput | null {
  if (!input) return null
  const command = input.command?.trim() || undefined
  const copyFiles = [...new Set(input.copyFiles)]
  if (!command && copyFiles.length === 0) return null
  return { copyFiles, ...(command ? { command } : {}), approved: input.approved }
}

function resolveRepositorySetupKey(repoPath: string, remoteUrl: string | null): string {
  if (remoteUrl) {
    try {
      return remoteKey(remoteUrl)
    } catch (error) {
      console.warn('[settings/device-repositories] Skipping unparseable remoteUrl; using canonical repoPath', safeErrorSummary(error))
    }
  }
  return repoPath
}

async function persistRepositorySetup(
  client: PoolClient,
  userId: string,
  setupRemoteKey: string,
  setupInput: DeviceRepositorySetupInput | null,
  fallbackVerifyCommand: string | null,
): Promise<StoredSetupRecipe | null> {
  const stored = normalizeSetupForStorage(setupInput)
  if (!stored) {
    await client.query(
      `UPDATE repository_settings SET setup=NULL, "updatedAt"=now() WHERE "userId"=$1 AND "remoteKey"=$2`,
      [userId, setupRemoteKey],
    )
    return null
  }
  // Seed verifyCommand on first insert from the repository's configured verification
  // command (falling back to any existing non-null verifyCommand on another device for
  // the same owner/repo) so creating a repository_settings row for setup never turns
  // into a NULL verifyCommand override on cloud claims.
  await client.query(
    `INSERT INTO repository_settings ("userId", "remoteKey", "verifyCommand", setup, "updatedAt")
     VALUES (
       $1,
       $2,
       COALESCE(
         $3::text,
         (SELECT dr."verifyCommand" FROM device_repos dr
          WHERE dr."userId"=$1 AND dr."repoPath"=$2 AND dr."verifyCommand" IS NOT NULL
          ORDER BY dr."createdAt" DESC LIMIT 1)
       ),
       $4::jsonb,
       now()
     )
     ON CONFLICT ("userId", "remoteKey")
     DO UPDATE SET setup=excluded.setup, "updatedAt"=now()`,
    [userId, setupRemoteKey, fallbackVerifyCommand, JSON.stringify(stored)],
  )
  return stored
}

async function readRepositorySetup(
  client: PoolClient,
  userId: string,
  setupRemoteKey: string,
): Promise<StoredSetupRecipe | null> {
  const { rows: [row] } = await client.query<{ setup: StoredSetupRecipe | null }>(
    `SELECT setup FROM repository_settings WHERE "userId"=$1 AND "remoteKey"=$2 LIMIT 1`,
    [userId, setupRemoteKey],
  )
  return row?.setup ?? null
}

function toDeviceRepositoryItem(row: DeviceRepoRow): DeviceRepositoryItem {
  return {
    id: row.id,
    deviceId: row.deviceId,
    repoKey: row.repoPath,
    repoPath: row.repoPath,
    remoteUrl: row.remoteUrl,
    localPath: row.localPath,
    baseBranch: row.baseBranch,
    verifyCommand: row.verifyCommand,
    setup: toDeviceRepositorySetup(row.setup),
    createdAt: row.createdAt.toISOString(),
  }
}

export async function listDeviceRepositories(
  actor: DevicePolicyActor,
  rawDeviceId: string,
): Promise<DeviceRepositoryListView> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await assertDeviceOwner(client, actor, deviceId, 'SHARE')
    const { rows } = await client.query<DeviceRepoRow>(
      `SELECT dr.id, dr."deviceId", dr."repoPath", dr."remoteUrl", dr."localPath", dr."baseBranch", dr."verifyCommand", rs.setup, dr."createdAt"
       FROM device_repos dr
       LEFT JOIN repository_settings rs ON rs."userId" = dr."userId" AND rs."remoteKey" = dr."repoPath"
       WHERE dr."deviceId"=$1 AND dr."userId"=$2
       ORDER BY dr."repoPath", dr.id`,
      [deviceId, actor.userId],
    )
    const fallbackKeys = [...new Set(
      rows
        .filter((row) => !row.setup && row.remoteUrl)
        .map((row) => ({ row, key: resolveRepositorySetupKey(row.repoPath, row.remoteUrl) }))
        .filter(({ row, key }) => key !== row.repoPath)
        .map(({ key }) => key),
    )]
    const fallbackByKey = new Map<string, StoredSetupRecipe | null>()
    if (fallbackKeys.length > 0) {
      const { rows: fallbackRows } = await client.query<{ remoteKey: string; setup: StoredSetupRecipe | null }>(
        `SELECT "remoteKey", setup FROM repository_settings WHERE "userId"=$1 AND "remoteKey" = ANY($2::text[])`,
        [actor.userId, fallbackKeys],
      )
      for (const fallbackRow of fallbackRows) {
        fallbackByKey.set(fallbackRow.remoteKey, fallbackRow.setup)
      }
    }
    await client.query('COMMIT')
    return {
      deviceId,
      source: 'device',
      repositories: rows.map((row) => {
        if (row.setup) return toDeviceRepositoryItem(row)
        const key = resolveRepositorySetupKey(row.repoPath, row.remoteUrl)
        return toDeviceRepositoryItem({ ...row, setup: fallbackByKey.get(key) ?? null })
      }),
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

type RepositoryTarget = Pick<PatchDeviceRepositoryInput, 'id' | 'repository' | 'repoKey'> | Repository

export async function writeDeviceRepository<T>(
  actor: DevicePolicyActor,
  deviceId: string,
  target: RepositoryTarget,
  write: (client: PoolClient, existing: DeviceRepoRow | undefined) => Promise<T>,
): Promise<T> {
  // Only PUT has a clone URL. PATCH and DELETE prefer the row ID over an alias.
  const upsert = 'key' in target
  const id = upsert ? undefined : target.id
  const lookup = upsert ? target.key : id ?? normalizeRepositoryInput((target.repository ?? target.repoKey)!).key
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await assertDeviceOwner(client, actor, deviceId, 'UPDATE')
    if (upsert) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`device-repo:${deviceId}:${target.key}`])
    }
    const { rows: [existing] } = await client.query<DeviceRepoRow>(
      `SELECT id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"
       FROM device_repos
       WHERE ${id ? 'id' : '"repoPath"'}=$1 AND "deviceId"=$2 AND "userId"=$3
       FOR UPDATE`,
      [lookup, deviceId, actor.userId],
    )
    const result = await write(client, existing)
    await ownerListChanged(client, actor.userId, ['device_list'])
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function saveRepository(
  actor: DevicePolicyActor,
  deviceId: string,
  input: PatchDeviceRepositoryInput,
  repository?: Repository,
): Promise<DeviceRepositoryItem> {
  const row = await writeDeviceRepository(actor, deviceId, repository ?? input, async (client, existing) => {
    let saved: DeviceRepoRow
    if (existing) {
      const { rows: [updated] } = await client.query<DeviceRepoRow>(
        `UPDATE device_repos
         SET "localPath"=$4, "baseBranch"=$5, "verifyCommand"=$6, "remoteUrl"=COALESCE("remoteUrl",$7)
         WHERE id=$1 AND "deviceId"=$2 AND "userId"=$3
         RETURNING id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"`,
        [existing.id, deviceId, actor.userId,
          input.localPath === undefined ? existing.localPath : input.localPath,
          input.baseBranch === undefined ? existing.baseBranch : input.baseBranch,
          input.verifyCommand === undefined ? existing.verifyCommand : input.verifyCommand,
          repository?.remoteUrl ?? null],
      )
      saved = updated!
    } else {
      if (!repository) throw new ActionFailureError('repoNotFound')
      const { rows: [inserted] } = await client.query<DeviceRepoRow>(
        `INSERT INTO device_repos (id, "deviceId", "userId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"`,
        [crypto.randomUUID(), deviceId, actor.userId, repository.key, repository.remoteUrl, input.localPath ?? null,
          input.baseBranch === undefined ? 'main' : input.baseBranch, input.verifyCommand ?? null],
      )
      saved = inserted!
    }
    const key = resolveRepositorySetupKey(saved.repoPath, saved.remoteUrl)
    const setup = input.setup !== undefined
      ? await persistRepositorySetup(client, actor.userId, key, input.setup, saved.verifyCommand)
      : await readRepositorySetup(client, actor.userId, key)
    return { ...saved, setup }
  })
  return toDeviceRepositoryItem(row)
}

export async function upsertDeviceRepository(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawInput: unknown,
): Promise<DeviceRepositoryItem> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const input = upsertDeviceRepositoryInput.parse(rawInput)
  return saveRepository(actor, deviceId, input, normalizeRepositoryInput((input.repository ?? input.repoKey)!))
}

export async function patchDeviceRepository(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawInput: unknown,
): Promise<DeviceRepositoryItem> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const input = patchDeviceRepositoryInput.parse(rawInput)
  return saveRepository(actor, deviceId, input)
}
