import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { alias, PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, agents, bots, deviceRepos, devices, threads } from '@/lib/db/schema'
import type { db } from '@/lib/db'
import { randomUUID } from 'node:crypto'
import { stableIdentity } from '@/lib/stable-identity'
import type { PoolClient } from 'pg'
import type { Harness } from '@mikka/protocol/harness'

type Actor = { userId: string; workspaceId: string }
type Input = { botId: string; agentId: string; deviceRepoId: string }
type Target = { deviceId: string; instructions: string; harness: Harness; baseBranch: string | null }
type FreshTarget = Target & { repoPath: string; remoteUrl: string | null }

export function cloudTaskIdentity(userId: string, key?: string) {
  if (key === undefined) return { digest: undefined, runId: randomUUID() }
  const { digest, id } = stableIdentity(JSON.stringify([userId, key]))
  return { digest, runId: id }
}

/** Task machines use official templates, so parent state and heartbeat are not
 * admission inputs. Only the owner's enabled runtime metadata and repository
 * policy are shared by ordinary tasks and independent Factory checks. */
export async function cloudTaskTarget(tx: Pick<PoolClient, 'query'>, actor: Actor, input: Input,
  desktop?: { runId: string; issueId: string }): Promise<FreshTarget | null> {
  const bot = alias(bots, 'b')
  const repository = desktop ? sql`runtime."repoId"` : sql`${input.deviceRepoId}`
  const { sql: text, params } = new PgDialect().sqlToQuery(sql`SELECT m."deviceId",a.instructions,a.harness,repo."baseBranch",repo."repoPath",repo."remoteUrl" FROM ${bots} b
    JOIN bot_desktops desktop ON desktop."botId"=b.id AND desktop."ownerId"=b."ownerId" AND desktop."workspaceId"=b."workspaceId"
    JOIN cloud_machines m ON m."workspaceId"=b."workspaceId" AND m."ownerId"=b."ownerId"
    JOIN ${devices} dev ON dev.id=m."deviceId" AND dev."ownerId"=b."ownerId" AND dev.kind='cloud' AND dev.enabled=true
    JOIN ${agents} a ON a.id=${input.agentId} AND a."userId"=b."ownerId" AND a."deviceId"=dev.id
    JOIN bot_cloud_runtimes runtime ON runtime."botId"=b.id AND runtime."ownerId"=b."ownerId" AND runtime."workspaceId"=b."workspaceId"
      AND runtime."agentId"=a.id AND runtime.harness=a.harness
    JOIN ${deviceRepos} repo ON repo.id=${repository} AND repo."deviceId"=dev.id AND repo."userId"=b."ownerId"
    WHERE ${and(eq(bot.id, input.botId), eq(bot.ownerId, actor.userId), eq(bot.workspaceId, actor.workspaceId), isNull(bot.archivedAt))}
      AND (repo."remoteUrl" IS NOT NULL OR repo.id=runtime."repoId")
      AND (repo."remoteUrl" IS NOT NULL OR NOT EXISTS (SELECT 1 FROM workspace_computer_policies p WHERE p."workspaceId"=b."workspaceId" AND p.permission='deny'))
    FOR SHARE OF b,desktop,m,dev,a,runtime,repo`)
  const { rows: [target] } = await tx.query<FreshTarget>(text, params)
  if (!target || !desktop) return target ?? null
  // The Bot's registered workspace authorizes desktop use. Only the current
  // worker's allocated workspace holds the files being continued.
  if (target.remoteUrl !== null || target.repoPath !== (await import('./bot-workspace')).botWorkspacePath(input.botId)) return null
  const machine = allocatedTaskMachine(actor, desktop.runId, sql`b.id=${input.botId} AND r."botId"=b.id
    AND r."issueId"=${desktop.issueId} AND r."finishedAt" IS NOT NULL AND m.state IN ('running','paused') AND repo.id=${input.deviceRepoId}
    AND r."agentDefinition"#>'{projectExecution,repositoryKey}'='null'::jsonb AND NOT r."agentDefinition" ? 'repositoryAdmission'
    AND repo."remoteUrl" IS NULL AND repo."localPath" IS NULL AND repo."repoPath"=${target.repoPath}`)
  const query = new PgDialect().sqlToQuery(sql`SELECT dev.id AS "deviceId",repo."baseBranch" ${machine}`)
  const { rows: [allocated] } = await tx.query<Pick<Target,'deviceId'|'baseBranch'>>(query.sql, query.params)
  return allocated ? { ...target, ...allocated } : null
}

/** Bootstrap transfers the Run and its repository to the task VM. The Agent
 * stays on the parent device, which need no longer be available. */
function allocatedTaskMachine(actor: Actor, runId: string, condition: SQL) {
  const run = alias(agentRuns, 'r')
  return sql`FROM ${agentRuns} r
    JOIN computer_run_bindings binding ON binding."runId"=r.id AND binding."ownerId"=r."userId" AND binding."workspaceId"=r."workspaceId"
    JOIN ${bots} b ON b.id=binding."botId" AND b."ownerId"=binding."ownerId" AND b."workspaceId"=binding."workspaceId" AND b."archivedAt" IS NULL
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b.id
      AND m."issueId"=r."issueId" AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
    JOIN ${devices} dev ON dev.id=m."deviceId" AND dev."ownerId"=r."userId" AND dev.kind='cloud' AND dev.enabled=true
    JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."userId"
    JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId" AND repo."deviceId"=dev.id AND repo."userId"=r."userId"
    WHERE ${and(eq(run.id, runId), eq(run.userId, actor.userId), eq(run.workspaceId, actor.workspaceId), isNull(run.stopRequestedAt), condition)}
      AND (r."botId" IS NULL OR r."botId"=b.id) AND m."sandboxId" IS NOT NULL
      AND (repo."remoteUrl" IS NOT NULL OR NOT EXISTS (SELECT 1 FROM workspace_computer_policies p WHERE p."workspaceId"=b."workspaceId" AND p.permission='deny'))
    FOR SHARE OF r,binding,b,m,dev,a,repo`
}

export async function ownedCloudTaskTarget(tx: Pick<PoolClient, 'query'>, actor: Actor, input: Input & { runId: string; issueId: string }): Promise<Target | null> {
  const machine = allocatedTaskMachine(actor, input.runId, sql`b.id=${input.botId} AND a.id=${input.agentId}
    AND repo.id=${input.deviceRepoId} AND r."issueId"=${input.issueId} AND r.status='queued' AND m.state IN ('running','paused','error')`)
  const { sql: text, params } = new PgDialect().sqlToQuery(sql`SELECT dev.id AS "deviceId",a.instructions,a.harness,repo."baseBranch" ${machine}`)
  const { rows: [target] } = await tx.query<Target>(text, params)
  return target ?? null
}

/** A live Run can receive messages in its runtime Bot's private workspace. */
export async function ownsCloudTaskWorkspace(tx: Pick<typeof db, 'execute'>, actor: Actor, runId: string) {
  const machine = allocatedTaskMachine(actor, runId, sql`m.state IN ('starting','running') AND r."deletedAt" IS NULL
    AND repo."remoteUrl" IS NULL AND repo."localPath" IS NULL AND EXISTS (
      SELECT 1 FROM ${threads} t WHERE t.id=r.thread_id AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId"
        AND t.issue_id=r."issueId" AND t.kind='work' AND t.archived_at IS NULL FOR SHARE OF t)`)
  const { rows: [target] } = await tx.execute<{ botId: string; repoPath: string }>(sql`SELECT b.id AS "botId",repo."repoPath" ${machine}`)
  return !!target && target.repoPath === (await import('./bot-workspace')).botWorkspacePath(target.botId)
}
