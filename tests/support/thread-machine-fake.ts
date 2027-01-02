import { createHash } from 'node:crypto'
import { FileNotFoundError } from 'e2b'
import { REGISTRATION_COMPLETE } from '../../lib/computer/registration-command'
import { CLOUD_WORKER_COMMAND } from '../../lib/computer/worker-command'
import { templateModelsFixture } from './template-models'
// A cloud run's own thread machine, as production provisions it, with only E2B
// replaced: the real ensureThreadMachine records the sandbox, the thread device
// and its repository, and moves the queued run onto that device. The fake
// sandbox's worker "registers" when its start command consumes the bootstrap, reporting
// the given harnesses (a task machine reports no computer broker).
import type { Pool, PoolClient } from 'pg'

type Harness = Record<string, unknown>

export async function fakeThreadMachines(pool: Pool, harnesses: Harness[]) {
  const catalogue = templateModelsFixture(undefined, { hostedSizes: true })
  const saved = { url: process.env.MIKKA_CLOUD_WORKER_URL, sha: process.env.MIKKA_CLOUD_WORKER_SHA, commit: process.env.MIKKA_CLOUD_WORKER_SOURCE_COMMIT, claude: process.env.E2B_CLAUDE_TEMPLATE, codex: process.env.E2B_CODEX_TEMPLATE }
  process.env.MIKKA_CLOUD_WORKER_URL = 'https://worker.invalid/mikka'
  process.env.MIKKA_CLOUD_WORKER_SHA = catalogue.sha
  process.env.MIKKA_CLOUD_WORKER_SOURCE_COMMIT = 'a'.repeat(40)
  const machines = await import('../../lib/cloud-computer/thread-machines')
  const { factoryAutomaticRuntime } = await import('../../lib/factory/automatic-dispatch')
  const realPark = factoryAutomaticRuntime.park
  const realEnqueue = factoryAutomaticRuntime.enqueue
  factoryAutomaticRuntime.enqueue = async (database, actor, previousRunId, runId) => {
    await (await import('../../lib/factory/cloud-stage-handoff')).handoffFactoryCloudStage(database, actor, previousRunId, runId)
  }
  const park = (database: Pool, actor: { userId: string; workspaceId: string }, runId: string, existing?: PoolClient) => machines.parkThreadMachine(database, actor, runId, async () => {}, existing)
  factoryAutomaticRuntime.park = async (database, actor, runId, nextRunId, existing) => {
    if (nextRunId && await machines.retainThreadMachineForHandoff(database, actor, runId, nextRunId, existing)) return
    await park(database, actor, runId, existing)
  }
  const real = { ...machines.threadMachineProvider }
  type TemplateRows = typeof catalogue.templates
  const writeTemplates = (templates: TemplateRows) => {
    const ids: Record<string, string> = { desktop: templates.desktop.templateId, claude: templates.claude.templateId, codex: templates.codex.templateId }
    const machineVariants = catalogue.machineVariants?.map(row => ({ ...row, templateId: ids[row.kind] ?? row.templateId }))
    Object.assign(process.env, {
      MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify({ version: 1, workerSha: catalogue.sha, templates, machineVariants }),
      E2B_BYO_COMPUTER_TEMPLATE: templates.desktop.templateId,
      E2B_CLAUDE_TEMPLATE: templates.claude.templateId,
      E2B_CODEX_TEMPLATE: templates.codex.templateId,
    })
  }
  const officialTemplates: TemplateRows = {
    desktop: { ...catalogue.templates.desktop, templateId: 'desktop', preinstalled: false },
    claude: { ...catalogue.templates.claude, templateId: 'claude', preinstalled: false },
    codex: { ...catalogue.templates.codex, templateId: 'codex', preinstalled: false },
  }
  let beforeRegistration: (() => Promise<void>) | undefined
  let beforeRegistrationAck: ((worker: { deviceId: string; token: string }) => Promise<void>) | undefined
  let beforeWorkerRead: (() => Promise<void>) | undefined
  let afterUpload: (() => Promise<void>) | undefined
  let publications = 0
  let beforeConnect: (() => Promise<void>) | undefined
  let beforeCreate: (() => Promise<void>) | undefined
  const credentials = new Map<string, string>()
  const missingWorkers = new Set<string>()
  const kills: string[] = []
  let workerBootstraps = 0
  const sandbox = (sandboxId: string) => {
    let handoff: { deviceId: string; credential: string } | undefined
    return {
      sandboxId,
      files: {
        read: async () => {
          const onRead = beforeWorkerRead
          beforeWorkerRead = undefined
          await onRead?.()
          if (missingWorkers.has(sandboxId)) throw new FileNotFoundError('worker source receipt unavailable')
          return catalogue.sha
        },
        write: async (path: string | { path: string; data: string }[], body?: unknown) => {
          // The handoff alone cannot register a worker that has not started.
          const files = typeof path === 'string' ? [{ path, data: body }] : path
          for (const file of files) {
            // A locator sidecar or maintenance file is not a worker bootstrap.
            if (!/^\/run\/mikka-viewer\/thread-[a-f0-9-]+\.json$/.test(file.path)) continue
            if (typeof file.data !== 'string') throw new Error('Fixture bootstrap must be text')
            const { deviceId, credential } = JSON.parse(file.data) as { deviceId: string; credential: string }
            handoff = { deviceId, credential }
            credentials.set(deviceId, credential)
            const uploaded = afterUpload
            afterUpload = undefined
            await uploaded?.()
          }
        },
      },
      commands: { run: async (command: string) => {
        if (command.includes('MIKKA_OFFICIAL_INSTANCE_BOOTSTRAP')) {
          workerBootstraps++
          missingWorkers.delete(sandboxId)
          return { stdout: `mikka-official-instance-ready ${process.env.MIKKA_CLOUD_WORKER_SOURCE_COMMIT} ${catalogue.sha}\n`, stderr: '', exitCode: 0 }
        }
        if (command.includes('cat /opt/mikka/worker-source-sha'))
          return { stdout: missingWorkers.has(sandboxId) ? '' : catalogue.sha + '\n', stderr: '', exitCode: missingWorkers.has(sandboxId) ? 1 : 0 }
        // Desktop/Git/runtime commands cannot impersonate an authenticated worker.
        const registering = command.includes(REGISTRATION_COMPLETE)
        if (registering || command.includes(CLOUD_WORKER_COMMAND)) {
          publications++
          if (!handoff) throw new Error('Fixture worker started without a bootstrap')
          const onStart = beforeRegistration
          beforeRegistration = undefined
          await onStart?.()
          const { deviceId, credential } = handoff
          const used = await pool.query('UPDATE device_tokens SET "lastUsedAt"=clock_timestamp() WHERE "boundDeviceId"=$1 AND "tokenHash"=$2 AND "revokedAt" IS NULL RETURNING id', [deviceId, createHash('sha256').update(credential).digest('hex')])
          if (used.rowCount !== 1) throw new Error('Fixture worker credential unavailable')
          await pool.query('UPDATE devices SET "lastSeenAt"=clock_timestamp(),"sessionOpenedAt"=clock_timestamp(),"sessionClosedAt"=NULL,enabled=true,harnesses=$2 WHERE id=$1', [deviceId, JSON.stringify(harnesses)])
          const onRegistered = beforeRegistrationAck
          beforeRegistrationAck = undefined
          await onRegistered?.({ deviceId, token: credential })
        }
        return { stdout: registering ? REGISTRATION_COMPLETE + '\n' : '', stderr: '', exitCode: 0 }
      } },
    }
  }
  Object.assign(machines.threadMachineProvider, {
    connect: async (sandboxId: string) => {
      const onConnect = beforeConnect
      beforeConnect = undefined
      await onConnect?.()
      return sandbox(sandboxId)
    },
    create: async (_snapshot: string, operationId: string) => {
      const onCreate = beforeCreate
      beforeCreate = undefined
      await onCreate?.()
      return sandbox(`sandbox-${operationId}`)
    },
    prepareKill: undefined,
    kill: async (sandboxId: string) => { kills.push(sandboxId) },
  })
  return {
    beforeNextRegistration(callback: () => Promise<void>) { beforeRegistration = callback },
    beforeNextRegistrationAck(callback: NonNullable<typeof beforeRegistrationAck>) { beforeRegistrationAck = callback },
    beforeNextWorkerRead(callback: () => Promise<void>) { beforeWorkerRead = callback },
    afterNextUpload(callback: () => Promise<void>) { afterUpload = callback },
    get publications() { return publications },
    beforeNextConnect(callback: () => Promise<void>) { beforeConnect = callback },
    beforeNextCreate(callback: () => Promise<void>) { beforeCreate = callback },
    uninstallWorker(sandboxId: string) { missingWorkers.add(sandboxId) },
    get workerBootstraps() { return workerBootstraps },
    get kills() { return [...kills] },
    useAdditiveTemplates() { writeTemplates(catalogue.templates) },
    useOfficialTemplates() { writeTemplates(officialTemplates) },
    enqueueDurable: realEnqueue,
    /** Runs the real pause transition; only the provider acknowledgement is synthetic. */
    park: (actor: { userId: string; workspaceId: string }, runId: string) => park(pool, actor, runId),
    /** Provisions a queued cloud run's thread machine; returns its device and the worker's device token. */
    async start(actor: { userId: string; workspaceId: string }, runId: string) {
      await machines.ensureThreadMachine(pool, actor, runId)
      const { deviceId } = (await pool.query<{ deviceId: string }>('SELECT "deviceId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0]
      return { deviceId, token: credentials.get(deviceId)! }
    },
    restore() {
      factoryAutomaticRuntime.park = realPark
      factoryAutomaticRuntime.enqueue = realEnqueue
      Object.assign(machines.threadMachineProvider, real)
      for (const [name, value] of [['MIKKA_CLOUD_WORKER_URL', saved.url], ['MIKKA_CLOUD_WORKER_SHA', saved.sha], ['MIKKA_CLOUD_WORKER_SOURCE_COMMIT', saved.commit], ['E2B_CLAUDE_TEMPLATE', saved.claude], ['E2B_CODEX_TEMPLATE', saved.codex]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value
      }
      catalogue.restore()
    },
  }
}

export type UploadedFile = { path: string; data: string }

export function uploadedFiles(path: string | UploadedFile[], body?: unknown): UploadedFile[] {
  return typeof path === 'string' ? [{ path, data: typeof body === 'string' ? body : '' }] : path
}

export function uploadedBootstrap(path: string | UploadedFile[], body?: unknown): { deviceId: string; credential: string } | undefined {
  const file = uploadedFiles(path, body).find(item => /^\/run\/mikka-viewer\/thread-[\w-]+\.json$/.test(item.path))
  return file ? JSON.parse(file.data) : undefined
}

