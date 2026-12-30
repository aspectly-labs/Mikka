// Opt-in item 9: real local daemons, normal owner APIs, unchanged lease/cron.
// SQL is read-only evidence in the runner's disposable database. This does not
// prove the separate 45-minute online-progress watchdog or production custody.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ownedDaemonGroups, processTable, suspendOwnedDaemon } from './daemon-fault.mjs'

const ended = new Set(['succeeded', 'failed', 'stopped', 'cancelled'])

export const daemonStatus = (root, dataDir) => JSON.parse(execFileSync(join(root, 'packages/daemon/node_modules/.bin/tsx'),
  [join(root, 'packages/daemon/bin/mikka.ts'), 'daemon', 'status', '--data-dir', dataDir],
  { cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 1_000_000, stdio: ['ignore', 'pipe', 'pipe'] }))

export function assertDeviceFaultConfiguration({ existing, platform, revision, expectedSource }) {
  assert.ok(!existing, 'The device fault test must own its fresh local stack; --existing cannot suspend another runner\'s daemon')
  assert.equal(platform, 'linux', 'The device fault test requires Linux process-tree ownership evidence')
  assert.match(revision, /^[a-f0-9]{40}$/, 'The device fault test source must be an immutable commit')
  assert.equal(expectedSource, revision, 'The device fault test requires the reviewed immutable LOCAL_LOOP_EXPECTED_SOURCE_SHA')
}

/** daemon.status.server is a connectivity enum, not the configured URL.
 * The owned launcher/descriptor pins the URL; RPC binds this process to its
 * private data directory and the device returned by the normal owner API. */
export function assertOnlineDaemonStatus(status, { dataDir, deviceId }) {
  assert.equal(status.server, 'online', 'The daemon must be connected to its configured server')
  assert.equal(status.signedIn, true)
  assert.equal(resolve(status.dataDir), resolve(dataDir), 'Daemon RPC returned another data directory')
  assert.ok(typeof status.deviceId === 'string' && status.deviceId.length, 'The daemon needs its own approved device')
  if (deviceId !== undefined) assert.equal(status.deviceId, deviceId)
}

// A heartbeat registers the owner-visible device before syncPass finishes
// loading repos and marks RPC server=online. Both observations are required.
export async function waitForOnlineDaemonStatus({ root, dataDir, deviceId, until, devices,
  readStatus = () => daemonStatus(root, dataDir), timeoutMs = 60_000, now = Date.now }) {
  const deadline = now() + timeoutMs
  let observed = 'RPC not listening'
  return until(async () => {
    assert.ok(now() < deadline, `Daemon readiness timed out after ${timeoutMs}ms (${observed})`)
    let value
    try { value = await readStatus() } catch (error) {
      // This is the CLI's explicit socket-not-created response. Authentication,
      // malformed protocol, RPC timeout and owner API failures must surface.
      if (error.status === 1 && String(error.stderr).trim() === `No daemon running for ${dataDir}`) return null
      throw error
    }
    assert.equal(resolve(value.dataDir), resolve(dataDir), 'Daemon RPC returned another data directory')
    if (deviceId !== undefined && value.deviceId != null) assert.equal(value.deviceId, deviceId)
    assert.ok(['unregistered', 'offline', 'online'].includes(value.server), 'Unexpected daemon server state')
    observed = `server=${value.server}, signedIn=${value.signedIn}`
    if (value.server !== 'online' || !value.signedIn || !value.deviceId) return null
    assertOnlineDaemonStatus(value, { dataDir, deviceId })
    const ownerOnline = (await devices()).some(entry => entry.id === value.deviceId && entry.online)
    observed += `, ownerDeviceOnline=${ownerOnline}`
    return ownerOnline ? value : null
  })
}

// This disposable owner's account and device have already been selected. Use
// the normal versioned Worker API, never the order of the online device list.
export async function configureLocalWorker({ workspaceId, deviceId, agentId, choice, candidates, json }) {
  const candidate = candidates.find(entry => entry.harness === 'claude_code' && entry.model === choice.apiKeyModel &&
    entry.source.kind === 'api_key' && entry.source.keyId === choice.apiKeyId)
  assert.ok(candidate, 'The selected scripted account must support Claude Code')
  const routing = { place: 'device', deviceId, agentId, harness: candidate.harness, model: candidate.model,
    source: candidate.source, effort: candidate.capabilities?.efforts?.[0] ?? null }
  const path = '/api/factory/workers/implementer?workspaceId=' + encodeURIComponent(workspaceId)
  const { worker } = await json(path)
  assert.equal(worker.id, 'implementer')
  assert.equal(worker.routing.place, 'inherit', 'The fault exercise requires an unconfigured disposable owner')
  const saved = await json(path, { version: worker.version, routing }, 'PATCH')
  for (const key of Object.keys(routing)) assert.deepEqual(saved.worker.routing[key], routing[key])
  return routing
}

export function assertLocalWorker(run, ownerId, worker) {
  const definition = run.agentDefinition
  assert.equal(run.userId, ownerId)
  assert.equal(run.deviceId, worker.deviceId)
  assert.equal(run.agentId, worker.agentId)
  assert.equal(definition.pinnedDeviceId, worker.deviceId)
  assert.equal(definition.harness, worker.harness)
  assert.equal(definition.model, worker.model)
  assert.equal(definition.apiKey?.keyId, worker.source.keyId)
  const { billingAccount, resourceBindings } = definition.executionIdentity
  assert.equal(billingAccount.runtime.kind, 'local_device')
  assert.equal(billingAccount.runtime.ownerId, ownerId)
  assert.equal(billingAccount.runtime.resourceId, worker.deviceId)
  assert.equal(billingAccount.model.resourceId, worker.source.keyId)
  assert.ok(resourceBindings.some(binding => binding.kind === 'device' && binding.id === worker.deviceId && binding.ownerId === ownerId))
}

export async function startLocalWork({ name, marker, ownerId, device, dispatch, run, until }) {
  assert.equal(device.worker.deviceId, device.id)
  const brief = `Create one task on deviceId ${device.id} with Claude Code in https://github.com/mikka-e2e/core-loop.git, newThread:true, readOnly:false.
Owner acceptance marker ${marker}. Write ${marker}.txt with exactly one line containing ${marker} followed by a newline. Run one finite sleep 300. Do not commit, push, publish a PR or dispatch further work. Preserve the acceptance marker in the task.`
  const id = await dispatch(name, brief)
  return until(async () => {
    const current = await run(id)
    assertLocalWorker(current, ownerId, device.worker)
    assert.ok(!ended.has(current.status), `The selected worker ended before fault injection (${current.status})`)
    return current.status === 'running' && current.sessionId ? current : null
  })
}

export function assertOfflineStop({ original, stopped, leaseExpiresAt, history, deviceB, ownerId, worker }) {
  assertLocalWorker(stopped, ownerId, worker)
  assert.equal(stopped.id, original.id)
  assert.equal(stopped.issueId, original.issueId)
  assert.equal(stopped.sessionId, original.sessionId)
  assert.equal(stopped.deviceRepoId, original.deviceRepoId)
  assert.equal(stopped.status, 'failed')
  assert.equal(stopped.stopReason, 'device_lost')
  assert.ok(leaseExpiresAt && stopped.finishedAt && new Date(stopped.finishedAt) >= new Date(leaseExpiresAt), 'Lease had not expired')
  assert.deepEqual(history.map(row => row.id), [original.id], 'A lost local lease must not create another execution')
  assert.notEqual(deviceB.deviceId, worker.deviceId)
  assert.equal(deviceB.server, 'online')
  assert.equal(deviceB.signedIn, true)
  assert.ok(!deviceB.runs.some(entry => entry.runId === original.id || entry.issueId === original.issueId),
    'The second device claimed work for the original issue')
}

export async function verifyOfflineDevice(context) {
  const { root, directory, runtime, ownerId, device, signal, progress, query, json, until, run,
    observations, b, stackPid, registerCleanup } = context
  const marker = `offline-${randomUUID()}`, filename = `${marker}.txt`
  const evidence = { marker, status: 'running', startedAt: new Date().toISOString(), deviceA: device.id,
    daemonStallMinutes: context.daemonStallMinutes, scenario: 'local-lease-expiry' }
  const record = async (phase, data = {}) => {
    Object.assign(evidence, data, { phase, updatedAt: new Date().toISOString() })
    await writeFile(join(directory, 'item9-offline.json'), JSON.stringify(evidence, null, 2), { mode: 0o600 })
    await progress('item9-offline', phase)
  }
  const status = dataDir => daemonStatus(root, dataDir)
  const online = (dataDir, deviceId) => waitForOnlineDaemonStatus({ root, dataDir, deviceId, until,
    devices: async () => (await json('/api/devices')).items ?? [] })
  let fault
  registerCleanup(() => fault?.resume())
  try {
    const owned = JSON.parse(await readFile(join(root, '.cache/dev-local/owned-daemon.json'), 'utf8'))
    assert.equal(owned.parentPid, stackPid, 'A must belong to the stack this runner started')
    assert.equal(owned.server, runtime.server)
    assert.equal(resolve(owned.dataDir), resolve(runtime.daemonDataDir))
    const aStatus = await online(runtime.daemonDataDir, device.id)
    ownedDaemonGroups(await processTable(), { ...owned, daemonPid: aStatus.pid, forbiddenPids: [process.pid, stackPid] })
    const bStatus = await online(b.dataDir)
    assert.notEqual(bStatus.deviceId, device.id, 'A and B need distinct approved device IDs')
    const priorPrs = new Set((await observations()).pullRequests.map(pr => pr.number))
    const refs = () => execFileSync('/usr/bin/git', ['--git-dir', runtime.scenario.barePath, 'show-ref'], { encoding: 'utf8' })
    const priorRefs = refs()
    const original = await startLocalWork({ ...context, name: 'item9', marker })
    const [linked] = await query(`SELECT t.id FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1 AND t."userId"=$2`, [original.id, ownerId])
    assert.ok(linked, 'The dispatch must have a real Factory task')
    const task = (await json(`/api/factory/tasks/${linked.id}`)).task
    assert.equal(task.issueId, original.issueId)
    assert.equal(task.stage, 'execute')
    await record('a-running', { taskId: task.id, requestEpoch: task.sourceEventId, originalRunId: original.id, deviceB: bStatus.deviceId })
    await until(async () => {
      const current = await run(original.id)
      assert.equal(current.status, 'running')
      assert.notEqual(current.publication, 'published')
      const active = status(runtime.daemonDataDir).runs.find(entry => entry.runId === original.id)
      if (!active?.worktree || !active.sessionId) return null
      assert.equal(active.sessionId, original.sessionId)
      assert.ok(resolve(active.worktree).startsWith(`${resolve(runtime.daemonDataDir)}${sep}`), 'A worktree escaped its owned data directory')
      try {
        assert.deepEqual(await readFile(join(active.worktree, filename)), Buffer.from(`${marker}\n`))
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    })
    const latest = await run(original.id)
    assert.ok(latest.leaseExpiresAt && new Date(latest.leaseExpiresAt).getTime() > Date.now())
    fault = await suspendOwnedDaemon({ ...owned, daemonPid: aStatus.pid, forbiddenPids: [process.pid, stackPid, b.pid, bStatus.pid] })
    // A heartbeat may still be in flight at suspension. Read the lease once it settles.
    await delay(1_000, undefined, { signal })
    const { leaseExpiresAt } = await run(original.id)
    assert.ok(leaseExpiresAt && new Date(leaseExpiresAt).getTime() >= new Date(latest.leaseExpiresAt).getTime(),
      'The suspended daemon lost its lease before the expiry check')
    await record('a-suspended', { leaseExpiresAt, wroteLocalFile: true, suspendedAt: fault.suspendedAt })
    const verify = async () => {
      const stopped = await run(original.id)
      const history = await query(`SELECT id FROM agent_runs WHERE "userId"=$1 AND ("issueId"=$2 OR "retryOf"=$3 OR thread_id=$4)`,
        [ownerId, original.issueId, original.id, original.thread_id])
      const deviceB = await online(b.dataDir, bStatus.deviceId)
      assertOfflineStop({ original, stopped, leaseExpiresAt, history, deviceB, ownerId, worker: device.worker })
      assert.equal((await json(`/api/factory/tasks/${task.id}`)).task.sourceEventId, task.sourceEventId)
      assert.notEqual(stopped.publication, 'published')
      assert.equal(refs(), priorRefs, 'The stopped work changed remote Git refs')
      assert.ok((await observations()).pullRequests.every(pr => priorPrs.has(pr.number)), 'The stopped work published a PR')
      return stopped
    }
    await until(async () => ended.has((await run(original.id)).status))
    const stopped = await verify()
    await record('a-expired', { stopReason: stopped.stopReason, stoppedAt: stopped.finishedAt })
    await fault.resume()
    await until(async () => {
      const local = status(runtime.daemonDataDir).runs.find(entry => entry.runId === original.id)
      return local && ended.has(local.state) ? local : null
    })
    await delay(65_000, undefined, { signal })
    await verify()
    await record('passed', { status: 'passed', retries: 0, claimedByB: false, finishedAt: new Date().toISOString() })
  } catch (error) {
    await record('failed', { status: 'failed', error: { name: error.name, code: error.code ?? null }, finishedAt: new Date().toISOString() })
    throw error
  } finally { await fault?.resume() }
}
