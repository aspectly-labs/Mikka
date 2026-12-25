import 'server-only'
import { z } from 'zod'
import { daemonTestMode, normalizeRepository, remoteKey } from '@mikka/protocol/repository'
import { pool } from '@/lib/db'
import { connectForCommitEffects } from '@/lib/db/commit-effects'
import { WorkspaceError } from '@/lib/workspace-access'
import type { EnterprisePrincipal } from '@/lib/enterprise/principal'
import { ActionFailureError } from '@/lib/action-error'
import { ownerListChanged } from '@/lib/live/lists'
import { runtimeEnv } from '@/lib/env/server'
import {
  patchDeviceRepositoryInput,
  upsertDeviceRepositoryInput,
  type DeviceRepositoryItem,
  type DeviceRepositoryListView,
  type DeviceRepositorySetupInput,
} from './device-policy-contract'

export interface DevicePolicyActor {
  userId: string
  tokenWorkspaceId?: string | null
  principal?: EnterprisePrincipal
}

interface StoredSetupRecipe {
  command?: string
  copyFiles?: string[]
  approved?: boolean
}

interface DeviceRepoRow {
  id: string
  deviceId: string
  repoPath: string
  remoteUrl: string | null
  localPath: string | null
  baseBranch: string | null
  verifyCommand: string | null
  setup?: StoredSetupRecipe | null
  createdAt: Date
}

export function parseDeviceUuid(deviceId: string): string {
  const parsed = z.uuid().safeParse(deviceId)
  if (!parsed.success) throw new ActionFailureError('deviceNotFound')
  return parsed.data
}

export function normalizeRepositoryInput(raw: string) {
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

export async function assertDeviceOwner(
  client: { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> },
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

function normalizeSetupForStorage(input: DeviceRepositorySetupInput | null): { copyFiles: string[]; command?: string; approved: boolean } | null {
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
    } catch {
      // boundary-fallback: legacy or non-standard remoteUrl may fail remoteKey parsing; fall back to canonical repoPath
    }
  }
  return repoPath
}

async function persistRepositorySetup(
  client: { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> },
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
  client: { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> },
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

export async function upsertDeviceRepository(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawInput: unknown,
): Promise<DeviceRepositoryItem> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const parsed = upsertDeviceRepositoryInput.parse(rawInput)
  const repository = normalizeRepositoryInput((parsed.repository ?? parsed.repoKey)!)
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await assertDeviceOwner(client, actor, deviceId, 'UPDATE')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`device-repo:${deviceId}:${repository.key}`])
    const { rows: [existing] } = await client.query<DeviceRepoRow>(
      `SELECT id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"
       FROM device_repos
       WHERE "deviceId"=$1 AND "userId"=$2 AND "repoPath"=$3
       FOR UPDATE`,
      [deviceId, actor.userId, repository.key],
    )
    let saved: DeviceRepoRow
    if (existing) {
      const nextLocalPath = parsed.localPath === undefined ? existing.localPath : parsed.localPath
      const nextBaseBranch = parsed.baseBranch === undefined ? existing.baseBranch : parsed.baseBranch
      const nextVerifyCommand = parsed.verifyCommand === undefined ? existing.verifyCommand : parsed.verifyCommand
      const nextRemoteUrl = existing.remoteUrl ?? repository.remoteUrl
      const { rows: [row] } = await client.query<DeviceRepoRow>(
        `UPDATE device_repos
         SET "remoteUrl"=$4, "localPath"=$5, "baseBranch"=$6, "verifyCommand"=$7
         WHERE id=$1 AND "deviceId"=$2 AND "userId"=$3
         RETURNING id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"`,
        [existing.id, deviceId, actor.userId, nextRemoteUrl, nextLocalPath, nextBaseBranch, nextVerifyCommand],
      )
      saved = row!
    } else {
      const { rows: [row] } = await client.query<DeviceRepoRow>(
        `INSERT INTO device_repos (id, "deviceId", "userId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"`,
        [
          crypto.randomUUID(),
          deviceId,
          actor.userId,
          repository.key,
          repository.remoteUrl,
          parsed.localPath ?? null,
          parsed.baseBranch === undefined ? 'main' : parsed.baseBranch,
          parsed.verifyCommand ?? null,
        ],
      )
      saved = row!
    }
    const setupKey = resolveRepositorySetupKey(saved.repoPath, saved.remoteUrl)
    const nextSetup = parsed.setup !== undefined
      ? await persistRepositorySetup(client, actor.userId, setupKey, parsed.setup, saved.verifyCommand)
      : await readRepositorySetup(client, actor.userId, setupKey)
    await ownerListChanged(client, actor.userId, ['device_list'])
    await client.query('COMMIT')
    return toDeviceRepositoryItem({ ...saved, setup: nextSetup })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function patchDeviceRepository(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawInput: unknown,
): Promise<DeviceRepositoryItem> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const parsed = patchDeviceRepositoryInput.parse(rawInput)
  const lookupKey = parsed.id
    ? null
    : normalizeRepositoryInput((parsed.repository ?? parsed.repoKey)!).key
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await assertDeviceOwner(client, actor, deviceId, 'UPDATE')
    const { rows: [existing] } = parsed.id
      ? await client.query<DeviceRepoRow>(
          `SELECT id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"
           FROM device_repos
           WHERE id=$1 AND "deviceId"=$2 AND "userId"=$3
           FOR UPDATE`,
          [parsed.id, deviceId, actor.userId],
        )
      : await client.query<DeviceRepoRow>(
          `SELECT id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"
           FROM device_repos
           WHERE "repoPath"=$1 AND "deviceId"=$2 AND "userId"=$3
           FOR UPDATE`,
          [lookupKey, deviceId, actor.userId],
        )
    if (!existing) throw new ActionFailureError('repoNotFound')
    const nextLocalPath = parsed.localPath === undefined ? existing.localPath : parsed.localPath
    const nextBaseBranch = parsed.baseBranch === undefined ? existing.baseBranch : parsed.baseBranch
    const nextVerifyCommand = parsed.verifyCommand === undefined ? existing.verifyCommand : parsed.verifyCommand
    const { rows: [updated] } = await client.query<DeviceRepoRow>(
      `UPDATE device_repos
       SET "localPath"=$4, "baseBranch"=$5, "verifyCommand"=$6
       WHERE id=$1 AND "deviceId"=$2 AND "userId"=$3
       RETURNING id, "deviceId", "repoPath", "remoteUrl", "localPath", "baseBranch", "verifyCommand", "createdAt"`,
      [existing.id, deviceId, actor.userId, nextLocalPath, nextBaseBranch, nextVerifyCommand],
    )
    const setupKey = resolveRepositorySetupKey(updated!.repoPath, updated!.remoteUrl)
    const nextSetup = parsed.setup !== undefined
      ? await persistRepositorySetup(client, actor.userId, setupKey, parsed.setup, updated!.verifyCommand)
      : await readRepositorySetup(client, actor.userId, setupKey)
    await ownerListChanged(client, actor.userId, ['device_list'])
    await client.query('COMMIT')
    return toDeviceRepositoryItem({ ...updated!, setup: nextSetup })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
