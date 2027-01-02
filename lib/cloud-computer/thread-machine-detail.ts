import 'server-only'
import { e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { Sandbox } from 'e2b'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { ComputerError } from '@/lib/computer/store'
import { cloudMachineState, type ThreadMachineState } from '@/lib/thread-machine'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { readComputerMetrics, connectComputer, computerGone } from '@/lib/computer/e2b-provider'
import { E2BKeyError } from '@/lib/secrets/e2b'
import { environmentSecretInjection, remoteRepositoryRef } from '@/lib/secrets/runtime'
import { createSecretMasker } from '@/lib/secrets/mask'
import { withTaskEnv } from '@mikka/protocol/task-env'
import { hostedSnapshot } from './sponsored-task'
import { isE2bSandboxGone } from './machine-types'
import type { Actor } from './subagents'
import { runtimeEnv } from '@/lib/env/server'

const pgDialect = new PgDialect()

type MachineRow = {
  runId: string; sandboxId: string | null; snapshotId: string | null; state: string
  workerLeaseId: string | null; workerLeaseUntil: Date | string | null
  filesystemSnapshotId: string | null; snapshotTakenAt: Date | null; snapshotState: string
  createdAt: Date | null; lastActiveAt: Date | null; templateKind: string | null
}
type FrozenEnvironment = {
  id?: string; name?: string
  setup?: { command?: string; copyFiles?: string[]; approved?: boolean } | null
  variables?: Record<string, string>; secretIds?: string[]
}

/** The Setup tab's machine detail for one thread (docs/design/thread-run-right-panel.md):
 * state, provider specs, the last metrics sample, session uptime and snapshot/setup recipe.
 * Everything it reports is read, never fabricated: provider calls that find a gone or paused
 * sandbox degrade that section, not the whole response. */
export async function readThreadMachineDetail(pool: Pool, actor: Actor, runId: string, signal: AbortSignal) {
  const runQuery = pgDialect.sqlToQuery(sql`SELECT "agentDefinition" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${actor.userId} AND "workspaceId"=${actor.workspaceId}`)
  const [machineRes, sessionsRes, runRes] = await Promise.all([
    pool.query<MachineRow>(`SELECT m."runId",m."sandboxId",m."snapshotId",m.state,
      m."workerLeaseId",m."workerLeaseUntil",m."filesystemSnapshotId",m."snapshotTakenAt",m."snapshotState",
      m."createdAt",m."lastActiveAt",m."templateKind"
    FROM thread_machines m WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3`, [runId, actor.userId, actor.workspaceId]),
    pool.query<{ startedAt: Date; endedAt: Date | null }>(`SELECT "startedAt","endedAt" FROM thread_machine_sessions
      WHERE "runId"=$1 AND "ownerId"=$2 ORDER BY "startedAt" DESC`, [runId, actor.userId]),
    pool.query<{ agentDefinition: { projectExecution?: { environment?: FrozenEnvironment } } | null }>(runQuery.sql, runQuery.params),
  ])
  const machine = machineRes.rows[0]
  if (!machine) throw new ComputerError(404, 'Thread machine unavailable')
  const sessions = sessionsRes.rows
  const uptimeSeconds = sessions.reduce((sum, row) => sum + Math.floor(((row.endedAt ?? new Date()).getTime() - new Date(row.startedAt).getTime()) / 1000), 0)
  const runningSession = sessions.find(row => !row.endedAt)
  const environment = runRes.rows[0]?.agentDefinition?.projectExecution?.environment
  const state: ThreadMachineState = cloudMachineState(machine.state, { sandboxId: machine.sandboxId, workerLeaseId: machine.workerLeaseId, workerLeaseUntil: machine.workerLeaseUntil })

  let sandbox: { state: string; startedAt: string | null; endAt: string | null; cpuCount: number | null; memoryMB: number | null; templateId: string | null } | null = null
  let metrics: { timestamp: string; cpuUsedPct: number; cpuCount: number; memUsed: number; memTotal: number; diskUsed: number; diskTotal: number } | null = null
  // A Cloudflare-sponsored machine never takes the owner's E2B key: its
  // provider reads are skipped rather than refused (devin-review).
  const ignoreMissingE2B = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try { return await work() }
    catch (error) {
      if (isE2bSandboxGone(error) || error instanceof E2BKeyError) return null
      throw error
    }
  }
  if (machine.sandboxId && machine.snapshotId !== hostedSnapshot && state !== 'ended' && state !== 'error') {
    const sandboxId = machine.sandboxId
    const info = await ignoreMissingE2B(async () => {
      const apiKey = (await e2bResourceAccount(actor.userId, 'sandbox', sandboxId)).apiKey
      return withE2BErrors(actor.userId, false, () => Sandbox.getInfo(sandboxId, { apiKey, requestTimeoutMs: 10_000, signal }))
    })
    if (info) sandbox = {
      state: info.state, startedAt: info.startedAt?.toISOString() ?? null, endAt: info.endAt?.toISOString() ?? null,
      cpuCount: info.cpuCount ?? null, memoryMB: info.memoryMB ?? null, templateId: info.templateId ?? null,
    }
    const latest = await ignoreMissingE2B(async () => {
      const end = new Date()
      const start = runningSession?.startedAt ? new Date(runningSession.startedAt) : new Date(end.getTime() - 5 * 60_000)
      return (await readComputerMetrics(actor.userId, sandboxId, start, end, signal)).at(-1) ?? null
    })
    if (latest?.timestamp) metrics = {
      timestamp: new Date(latest.timestamp).toISOString(), cpuUsedPct: latest.cpuUsedPct,
      cpuCount: latest.cpuCount, memUsed: latest.memUsed, memTotal: latest.memTotal,
      diskUsed: latest.diskUsed, diskTotal: latest.diskTotal,
    }
  }

  return {
    runId,
    kind: 'cloud' as const,
    state,
    sandboxId: machine.sandboxId ? machine.sandboxId.slice(0, 6) : null,
    templateKind: machine.templateKind,
    createdAt: machine.createdAt ? new Date(machine.createdAt).toISOString() : null,
    lastActiveAt: machine.lastActiveAt ? new Date(machine.lastActiveAt).toISOString() : null,
    sandbox,
    metrics,
    uptimeSeconds,
    runningSince: runningSession ? new Date(runningSession.startedAt).toISOString() : null,
    snapshot: { filesystemSnapshotId: machine.filesystemSnapshotId, snapshotTakenAt: machine.snapshotTakenAt ? new Date(machine.snapshotTakenAt).toISOString() : null, state: machine.snapshotState },
    setup: environment?.setup ? { command: environment.setup.command ?? null, copyFiles: environment.setup.copyFiles ?? [], approved: environment.setup.approved === true } : null,
    environment: environment?.id ? { id: environment.id, name: environment.name ?? null } : null,
  }
}

/** 「Run setup again」 (#2940): re-executes the frozen recipe's command inside
 * the thread's own sandbox worktree. copyFiles are not re-copied — their
 * sources live on the admission-side checkout, unavailable to a rerun; the
 * command is the repeatable half. Returns the exit code and the tail. */
export async function rerunThreadMachineSetup(pool: Pool, actor: Actor, runId: string, signal: AbortSignal) {
  const runQuery = pgDialect.sqlToQuery(sql`
    SELECT r."worktreePath",r."agentDefinition",repo."remoteUrl" FROM ${agentRuns} r
    LEFT JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}`)
  const run = (await pool.query<{ worktreePath: string | null; remoteUrl: string | null;
    agentDefinition: { projectExecution?: { environment?: FrozenEnvironment | null } | null } | null }>(runQuery.sql, runQuery.params)).rows[0]
  if (!run?.worktreePath) throw new ComputerError(404, 'Thread machine unavailable')
  const environment = run.agentDefinition?.projectExecution?.environment
  const recipe = environment?.setup
  if (!environment || !recipe?.command) throw new ComputerError(409, 'No setup recipe')

  const machine = (await pool.query<{ sandboxId: string | null; snapshotId: string | null; state: string }>(
    `SELECT "sandboxId","snapshotId",state FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3`,
    [runId, actor.userId, actor.workspaceId])).rows[0]
  // A rerun must never wake billable compute: E2B connect resumes a paused
  // machine without reopening its uptime record, so only a running machine
  // takes it. A sponsored machine never takes the owner's E2B key.
  if (!machine?.sandboxId || machine.state !== 'running' || machine.snapshotId === hostedSnapshot)
    throw new ComputerError(409, 'Thread machine unavailable')

  let injection: { env: Record<string, string>; secretNames: string[] }
  try {
    injection = await environmentSecretInjection(actor.workspaceId, remoteRepositoryRef(run.remoteUrl),
      { variables: environment.variables ?? {}, secretIds: environment.secretIds ?? [] }, runtimeEnv(), actor.userId)
  } catch (error) { throw Object.assign(new ComputerError(409, 'Thread environment unavailable'), { cause: error }) }
  // Same reserved-name execution guard the device runtime applies to the claim's taskEnv.
  const taskEnv = withTaskEnv({}, injection.env).env
  const mask = createSecretMasker(injection.secretNames.map(name => ({ name, value: injection.env[name] ?? '' })))

  let sandbox
  try {
    sandbox = await connectComputer(actor.workspaceId, machine.sandboxId, signal)
  } catch (error) {
    if (computerGone(error)) throw Object.assign(new ComputerError(409, 'Thread machine unavailable'), { cause: error })
    throw error
  }
  const result = await sandbox.commands.run(recipe.command, {
    cwd: run.worktreePath,
    envs: taskEnv,
    timeoutMs: 30 * 60_000,
    signal,
  })
  return { exitCode: result.exitCode, stdout: mask(result.stdout).slice(-4000), stderr: mask(result.stderr).slice(-4000) }
}
