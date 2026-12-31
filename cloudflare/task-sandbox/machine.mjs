import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'
import { Files } from '@cloudflare/sandbox'
import { startTaskImage, TaskStartError } from './start.mjs'
import { machineGrant, sameGrant, workspaceName, liveUntil, verifyCheckpoint, WORKSPACE_MACHINES, CHECKPOINT_TIME_MS } from '@mikka/protocol/task-machine-grant'
import { TaskFiles } from './files.mjs'
import { processOptions, taskProcess, stopTaskProcesses } from './process.mjs'
import { TaskWorkspace } from './workspace.mjs'
import { readComputeMeter, measuredComputeInterval } from './compute-meter.mjs'
import { capturePortableWorkspace, readPortableWorkspace, deletePortableWorkspace, stagePortableWorkspace, validArchiveId } from './portable-workspace.mjs'
import { routeReviewBrowser, review, reviewBrowser } from './review-operations.mjs'
import { captureReviewExit, prepareReviewGuest, restoreReviewExit } from './review-guest.mjs'

export { DirectoryBackupGateway } from '@cloudflare/sandbox'

// A portable opening skips restore. Only a committed stage can replace the previous checkpoint.
const workspaceReady = run => !run.grant.portableWorkspace || run.portableStaged

function requireWorkspace(run) {
  if (!workspaceReady(run)) throw Error('Portable task workspace is not staged')
}

// Only the private Node binding controls compute. The isolated preview hostname
// reaches the original guest gateway and cannot select a task operation.
export default class TaskMachines extends WorkerEntrypoint {
  fetch(request) { return routeReviewBrowser(request, this.env) }
  #endpoint(identity) {
    const grant = machineGrant(identity)
    return this.env.TASKS.getByName(workspaceName(grant))
  }
  open(identity) { return this.#endpoint(identity).open(identity) }
  park(identity) { return this.#endpoint(identity).park(identity) }
  portableArchive(identity, operation, id, worktreeRunId) { return this.#endpoint(identity).portableArchive(identity, operation, id, worktreeRunId) }
  stagePortableArchive(identity, bytes) { return this.#endpoint(identity).stagePortableArchive(identity, bytes) }
  review(identity, op) { return this.#endpoint(identity).review(identity, op) }
  status(identity) { return this.#endpoint(identity).status(identity) }
  meter(identity, index, rollover) { return this.#endpoint(identity).meter(identity, index, rollover) }
  spawn(identity, options) { return this.#endpoint(identity).spawn(identity, options) }
  removePath(identity, path, options) { return this.#endpoint(identity).removePath(identity, path, options) }
  readFile(identity, path) { return this.#endpoint(identity).readFile(identity, path) }
  writeFile(identity, path, bytes) { return this.#endpoint(identity).writeFile(identity, path, bytes) }
}

// One object per workspace counts its running machines. Release the slot only
// after the dedicated compute has confirmed stop.
export class TaskCapacity extends DurableObject {
  acquire(task) {
    return this.ctx.storage.transaction(async tx => {
      const slots = await tx.list({ prefix: 'running:' })
      if (slots.has('running:' + task)) return true
      if (slots.size >= WORKSPACE_MACHINES) return false
      await tx.put('running:' + task, true)
      return true
    })
  }
  release(task) { return this.ctx.storage.delete('running:' + task) }
}

export class TaskMachine extends DurableObject {
  queue = Promise.resolve()
  constructor(ctx, env) {
    super(ctx, env)
    this.workspace = new TaskWorkspace(ctx, env.WORKSPACES)
    ctx.blockConcurrencyWhile(async () => {
      const run = await ctx.storage.get('run')
      if (!run || run.stoppedAt) return
      if (await ctx.storage.get('nativeWriter')) {
        // DO restart lost the live streams. Stop every writer from the same
        // task, preserve its actual working tree and retire its lease.
        await this.stop(run, 'interrupted', true)
        return
      }
      if (ctx.container?.running) await ctx.container.setInactivityTimeout(this.idleLimit(run))
      await ctx.storage.setAlarm(Math.max(Date.now() + 1, run.settledAt ? Date.now() : run.expiresAt))
    })
  }
  exclusive(operation) {
    const next = this.queue.then(operation)
    this.queue = next.catch(() => {})
    return next
  }
  idleLimit(run) { return Math.max(1, run.expiresAt + CHECKPOINT_TIME_MS - Date.now()) }
  admission(grant) { return this.env.CAPACITY.getByName('workspace:' + grant.workspaceId) }
  async startImage(run) {
    const container = this.ctx.container
    if (!container) throw new Error('Task container unavailable')
    // The grant's size is the billed instance type the admission recorded
    // (#3080). Older grants without one keep the default standard-3.
    await startTaskImage(container, { image: container.images.task, instance: run.grant.size ?? 'standard-3',
      enableInternet: this.env.NATIVE_TASK_EGRESS === 'direct',
      // The prepaid lease, renewed in place, decides when it stops; never a fixed run length.
      entrypoint: ['sleep', 'infinity'] }, this.idleLimit(run))
  }
  async verifyScope(grant) {
    if (this.ctx.id.toString() !== this.env.TASKS.idFromName(workspaceName(grant)).toString()) {
      throw new Error('Task machine scope mismatch')
    }
  }
  open(identity) { return this.#openScoped(identity, null) }
  review(identity, operation) {
    return review(this, identity, operation, (grant, scope) => this.#openScoped(grant, scope))
  }
  reviewBrowser(alias, request) { return reviewBrowser(this, alias, request) }
  #openScoped(identity, review) {
    const grant = machineGrant(identity)
    return this.exclusive(async () => {
      await this.verifyScope(grant)
      const store = this.ctx.storage, now = Date.now()
      if (review && (await store.get('review-lease:' + review.leaseId))?.closed) throw Error('Task review lease expired')
      const prior = await store.get('run')
      if (prior && sameGrant(prior.grant, grant)) {
        if (Boolean(prior.review) !== Boolean(review)) throw Error('Task machine run mismatch')
        const portable = grant.portableWorkspace
        const expected = prior.grant.portableWorkspace
        if (portable && (!expected || portable.size !== expected.size || portable.sha256 !== expected.sha256 ||
          portable.headSha !== expected.headSha)) throw Error('Task machine run mismatch')
        verifyCheckpoint(grant.requiredCheckpoint, this.ctx.id.toString(), prior.grant.requiredCheckpoint)
        verifyCheckpoint(prior.grant.requiredCheckpoint, this.ctx.id.toString(), grant.requiredCheckpoint)
        if (prior.settledAt || prior.stoppedAt) throw new Error('Task machine run already settled')
        if (!this.ctx.container?.running || prior.state !== 'running') throw new Error('Task machine interrupted')
        // An expired lease cannot be revived even if its alarm is delayed.
        liveUntil(prior, now)
        const expiresAt = liveUntil(grant, now)
        if (expiresAt > prior.expiresAt) {
          const renewed = { ...prior, expiresAt }
          await store.put('run', renewed)
          await store.setAlarm(expiresAt)
          await this.ctx.container.setInactivityTimeout(this.idleLimit(renewed))
        }
        return { state: 'running', restored: prior.restored, instanceId: this.ctx.id.toString() }
      }
      if (prior && !prior.stoppedAt) throw new Error('Task machine already has a writer')
      // Old deployments fenced the entire run. Keep every existing tombstone.
      // New runs can resume on a distinct API-authorized operation.
      if (await store.get('closed:' + grant.runId) || await store.get('closed-operation:' + grant.operationId)) {
        throw new Error('Task machine run already settled')
      }
      if (grant.requiredCheckpoint) verifyCheckpoint(grant.requiredCheckpoint, this.ctx.id.toString(), await store.get('checkpoint'))
      let witness
      if (review) {
        const proof = await store.get('reviewCheckpoint')
        if (!prior?.stoppedAt || prior.grant.runId !== grant.runId ||
            (prior.review?.sourceOperationId ?? prior.grant.operationId) !== review.sourceOperationId ||
            !proof || !grant.requiredCheckpoint || proof.id !== grant.requiredCheckpoint.id || proof.sha256 !== grant.requiredCheckpoint.sha256 ||
            proof.witness.runId !== grant.runId || proof.witness.deviceId !== review.deviceId ||
            proof.witness.worktreePath !== review.worktreePath) throw Error('Original task review checkout unavailable')
        witness = proof.witness
      }
      const expiresAt = liveUntil(grant, now)
      const run = { state: 'starting', grant, expiresAt, admittedAt: now, ...(review ? {review} : {}) }
      await store.setAlarm(expiresAt)
      await store.put('run', run)
      if (!await this.admission(grant).acquire(this.ctx.id.toString())) {
        if (prior) await store.put('run', prior)
        else await store.delete('run')
        await store.deleteAlarm()
        throw new Error('Workspace task machine capacity exhausted')
      }
      try {
        await this.startImage(run)
        if (grant.metered) await store.put('compute-meter:' + grant.operationId, { index: 0, sample: await readComputeMeter(this.ctx.container) })
        // The native product image must protect the kernel before importing
        // task files, registering the daemon or granting its first process.
        const reviewBoot = this.env.NATIVE_TASK_EGRESS === 'direct'
          ? await prepareReviewGuest(this.ctx.container)
          : undefined
        const restored = grant.portableWorkspace ? false : await this.workspace.restore()
        if (review) {
          if (!restored || !reviewBoot) throw Error('Original task review checkout unavailable')
          await restoreReviewExit(this.ctx.container, witness)
        } else if (restored && this.env.NATIVE_TASK_EGRESS === 'direct') await this.transferNativeHistory('restore')
        if (!restored) await new Files(this.ctx.container).mkdir('/workspace', { recursive: true })
        await store.put('run', { ...run, restored, ...(reviewBoot ? { reviewBoot } : {}), state: 'running' })
        return { state: 'running', restored, instanceId: this.ctx.id.toString() }
      } catch (error) {
        // No task operation has been authorized. Preserve the prior manifest
        // if cold restoration failed, and never admit an empty substitute.
        const failed = error instanceof TaskStartError ? { ...run, startFailure: error.code } : run
        await this.stop(failed, 'start_failed', false)
        throw error
      }
    })
  }
  async current(grant) {
    await this.verifyScope(grant)
    const run = await this.ctx.storage.get('run')
    if (!run || !sameGrant(run.grant, grant)) throw new Error('Task machine run mismatch')
    return run
  }
  status(identity) {
    const grant = machineGrant(identity)
    return this.exclusive(async () => {
      await this.verifyScope(grant)
      const run = await this.ctx.storage.get('run')
      if (!run || !sameGrant(run.grant, grant)) return { state: 'absent' }
      if (!run.stoppedAt && run.state === 'running' && !this.ctx.container?.running) {
        return this.stop(run, 'interrupted', true)
      }
      return this.receipt(run)
    })
  }
  withMachine(identity, operation, allowPortableCapture = false) {
    const grant = machineGrant(identity)
    return this.exclusive(async () => {
      const run = await this.current(grant)
      if (run.review) throw Error('Task workspace has an exclusive human reviewer')
      // Terminal capture is authorized for this exact released operation. It
      // fences and quiesces the daemon before reading its final workspace.
      const finalArchive = allowPortableCapture && grant.archiveOnly === true
      liveUntil({ expiresAt: finalArchive ? run.expiresAt : Math.min(grant.expiresAt, run.expiresAt) }, Date.now())
      if (run.state !== 'running' || !this.ctx.container?.running) throw new Error('Task machine is not running')
      if (!finalArchive && await this.ctx.storage.get('nativeWriter')) throw new Error('Task workspace has an active native writer')
      if (run.portableArchiveFence && !allowPortableCapture) throw Error('Task workspace is being archived')
      return operation(this.ctx.container, run)
    })
  }
  spawn(identity, options) {
    const checked = processOptions(options)
    return this.withMachine(identity, async (container, run) => {
      requireWorkspace(run)
      const nonce = crypto.randomUUID()
      // Persist the writer before external I/O. Restarting the object fences
      // this operation even if the provider started it before returning a handle.
      await this.ctx.storage.put('nativeWriter', nonce)
      try {
        return await taskProcess(container, checked, () => this.exclusive(async () => {
          if (await this.ctx.storage.get('nativeWriter') !== nonce) return
          await this.saveNativeWorkspace(container)
          await this.ctx.storage.delete('nativeWriter')
          await this.workspace.prune()
        }))
      } catch (error) {
        await this.stop(run, 'interrupted', true)
        throw error
      }
    })
  }
  portableArchive(identity, operation, id, worktreeRunId) {
    return this.withMachine(identity, async (container, run) => {
      const store = this.ctx.storage
      const key = 'portable-archive:' + run.grant.operationId
      if (operation === 'capture') {
        requireWorkspace(run)
        // Only the API's terminal grant may name a prior checkout in the
        // restored task image. The operation and archive stay with this run.
        if (!validArchiveId(id) || !validArchiveId(worktreeRunId) ||
            (worktreeRunId !== run.grant.runId && (identity.archiveOnly !== true || !run.restored)))
          throw Error('Invalid task machine grant')
        const old = await store.get(key)
        if (old && old !== id) await deletePortableWorkspace(container, old)
        await store.put('run', { ...run, portableArchiveFence: true })
        await stopTaskProcesses(container)
        const receipt = await capturePortableWorkspace(container, worktreeRunId, id)
        await store.put(key, id)
        return receipt
      }
      if (!id || await store.get(key) !== id) throw Error('Portable task workspace is unavailable')
      if (operation === 'read') return readPortableWorkspace(container, id)
      if (operation !== 'delete') throw Error('Invalid portable task workspace operation')
      await deletePortableWorkspace(container, id)
      await store.delete(key)
      return null
    }, true)
  }
  stagePortableArchive(identity, bytes) {
    return this.withMachine(identity, async (container, run) => {
      if (!run.grant.portableWorkspace || !bytes) throw Error('Portable task workspace is unavailable')
      if (run.portableStaged) { await bytes.cancel(); return run.grant.portableWorkspace }
      await stagePortableWorkspace(container, run.grant.runId, run.grant.portableWorkspace, bytes)
      await this.ctx.storage.put('run', { ...run, portableStaged: true })
      return run.grant.portableWorkspace
    })
  }
  async transferNativeHistory(operation) {
    const process = await this.ctx.container.exec(['/usr/bin/setpriv', '--reuid=1000','--regid=1000','--clear-groups',
      '--inh-caps=-all','--ambient-caps=-all','--bounding-set=-all','--no-new-privs',
      '/usr/bin/python3','-I','/opt/mikka/task-sandbox/native-history.py',operation], {user:'0:0'})
    if ((await process.output()).exitCode !== 0) throw Error('Native conversation checkpoint unavailable')
  }
  async saveNativeWorkspace(container) {
    await stopTaskProcesses(container)
    if (this.env.NATIVE_TASK_EGRESS === 'direct') await this.transferNativeHistory('save')
    return this.workspace.checkpoint()
  }
  readFile(identity, path) {
    return this.withMachine(identity, container => new TaskFiles(container).read(path))
  }
  editFiles(identity, edit) {
    return this.withMachine(identity, async (container, run) => {
      requireWorkspace(run)
      await edit(new TaskFiles(container))
      const checkpoint = await this.workspace.checkpoint()
      await this.workspace.prune()
      return checkpoint
    })
  }
  removePath(identity, path, options) {
    return this.editFiles(identity, files => files.remove(path, options))
  }
  writeFile(identity, path, bytes) {
    return this.editFiles(identity, files => files.write(path, bytes))
  }
  park(identity) {
    const grant = machineGrant(identity)
    return this.exclusive(async () => {
      await this.verifyScope(grant)
      const store = this.ctx.storage
      const run = await store.get('run')
      if (run && sameGrant(run.grant, grant)) return this.stop(run, 'settled', true)
      if (!(grant.metered && grant.expiresAt === 0)) throw Error('Task machine run mismatch')
      // Fence the exact abandoned operation even if its open request has
      // not arrived. Never disturb another run in the same workspace.
      await store.put('closed-operation:' + grant.operationId, true)
      return { state: 'absent' }
    })
  }
  meter(identity, index, rollover) {
    const grant = machineGrant(identity)
    if (!Number.isSafeInteger(index) || index < 0 || typeof rollover !== 'boolean') throw Error('Invalid task compute meter request')
    return this.exclusive(async () => {
      await this.verifyScope(grant)
      const store = this.ctx.storage, key = 'compute-receipt:' + grant.operationId + ':' + index
      const prior = await store.get(key)
      if (prior) return prior
      if (!rollover) {
        if (await store.get('closed-operation:' + grant.operationId)) {
          const active = await store.get('compute-meter:' + grant.operationId)
          if (!active || index > active.index || (active.final && index >= active.index)) return { notStarted: true }
          if (index === active.index) return { measurementUnavailable: true }
        }
        return null
      }
      const run = await this.current(grant)
      if (!run.grant.metered || run.stoppedAt || !this.ctx.container?.running) return null
      return this.sealComputeMeter(run, index, false)
    })
  }
  async sealComputeMeter(run, index, final) {
    const { operationId } = run.grant
    const store = this.ctx.storage, activeKey = 'compute-meter:' + operationId
    const active = await store.get(activeKey)
    if (!active || active.index !== index || active.final) return null
    const sample = await readComputeMeter(this.ctx.container)
    const measured = measuredComputeInterval(active.sample, sample)
    if (!measured) return null
    const receipt = { index, ...measured, observedAt: sample.observedAt }
    await store.put({
      ['compute-receipt:' + operationId + ':' + index]: receipt,
      [activeKey]: { index: index + 1, sample, final },
    })
    return receipt
  }
  receipt(run) {
    return { state: run.state, outcome: run.outcome, ...(run.startFailure ? { startFailure: run.startFailure } : {}), admittedAt: run.admittedAt, settledAt: run.settledAt,
      stoppedAt: run.stoppedAt, checkpoint: run.checkpoint, instanceId: this.ctx.id.toString() }
  }
  async stop(run, outcome, saveRequested) {
    if (run.stoppedAt) return this.receipt(run)
    const save = saveRequested && workspaceReady(run)
    const store = this.ctx.storage, container = this.ctx.container
    if (!run.settledAt) {
      run = { ...run, settledAt: Date.now(), outcome, state: 'stopping' }
      await store.put('run', run)
    }
    await store.setAlarm(Date.now() + 15_000)
    const saveUntil = run.grant.metered ? run.settledAt + CHECKPOINT_TIME_MS : Infinity
    if (save && !run.checkpoint && container?.running && Date.now() < saveUntil) {
      try {
        const witness = run.reviewBoot && run.outcome === 'settled'
          ? await captureReviewExit(container, run.grant.runId).catch(() => null) : null
        const checkpoint = await store.get('nativeWriter') ? await this.saveNativeWorkspace(container) : await this.workspace.checkpoint()
        run = { ...run, checkpoint }
        await store.put({run, reviewCheckpoint:witness ? {...checkpoint, witness} : null})
      } catch (error) {
        if (Date.now() < saveUntil) throw error
      }
    }
    if (save && !run.checkpoint) {
      const saved = await store.get('checkpoint')
      run = { ...run, outcome: 'interrupted', checkpoint: saved ? { id: saved.id, bytes: saved.size, sha256: saved.sha256 } : null }
    }
    if (run.grant.metered && container?.running) {
      const meter = await store.get('compute-meter:' + run.grant.operationId)
      if (meter && !meter.final) await this.sealComputeMeter(run, meter.index, true).catch(() => null)
    }
    if (container?.running) await container.destroy()
    if (container?.running) throw new Error('Task machine stop unconfirmed')
    await store.delete('nativeWriter')
    await this.admission(run.grant).release(this.ctx.id.toString())
    const stopped = { ...run, state: 'stopped', stoppedAt: Date.now() }
    // Commit the stop and its operation fence atomically.
    await store.put({ run: stopped, ['closed-operation:' + run.grant.operationId]: true })
    await this.workspace.prune()
    for (const [key, lease] of await store.list({prefix:'review-lease:'})) {
      if ((lease.discardAfter ?? lease.scope?.expiresAt ?? Infinity) >= Date.now()) continue
      if (lease.preview) await store.delete('review-alias:' + lease.preview.alias)
      await store.delete(key)
    }
    await store.deleteAlarm()
    return this.receipt(stopped)
  }
  alarm() {
    return this.exclusive(async () => {
      const run = await this.ctx.storage.get('run')
      if (!run || run.stoppedAt) { await this.workspace.prune(); return }
      if (run.settledAt || Date.now() >= run.expiresAt) {
        await this.stop(run, 'deadline', run.state !== 'starting' && run.outcome !== 'start_failed')
      } else await this.ctx.storage.setAlarm(run.expiresAt)
    })
  }
}
