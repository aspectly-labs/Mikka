import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { BlueprintGrant } from '../factory/blueprint-authority'
import { causeFields } from '@mikka/protocol/coded-error'
import { portableTaskWorkspaceReceiptSchema } from '@mikka/protocol/device'
import { openVerifiedWorkspaceArchive, type loadTaskWorkspaceArchive } from '../cloud-computer/task-workspace-archive-store'
import type { Masker } from '../secrets/mask'
import { releaseGrant, withSponsoredTaskGrant, type TaskMachineActor } from '../cloud-computer/sponsored-task'
import { newWebSocketRpcSession, type RpcTarget } from 'capnweb'
import { WebSocket } from 'undici'
import { cloudflareTaskConnection, type TaskMachineGrant, type TaskWorkspaceBinding } from './cloudflare-task-connection'
import { readEnv } from '../env/server'

const origin = 'http://task-machine.internal'
interface ProcessHandle extends RpcTarget {
  wait(): Promise<{ exitCode: number }>
  kill(): Promise<unknown>
}
interface Spawn extends RpcTarget {
  spawn(grant: TaskMachineGrant, options: Parameters<TaskWorkspaceBinding['spawn']>[1]): Promise<{
    pid: number; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>
    stdin?: WritableStream<Uint8Array>; handle: ProcessHandle
  }>
}

function token() {
  const capability = readEnv('MIKKA_TASK_MACHINE_BRIDGE_TOKEN')
  if (!capability) throw Error('Private task machine bridge unavailable')
  return 'Bearer ' + capability
}
function request(path: string, body: unknown, signal = AbortSignal.timeout(70_000)) {
  return fetch(origin + '/v1/' + path, {
    method: 'POST', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json', authorization: token() }, body: JSON.stringify(body), signal,
  })
}
export function taskReviewRequest(grant: TaskMachineGrant, operation: Record<string, unknown>, signal?: AbortSignal) {
  return request('review', { grant, operation }, signal)
}
export class CloudflareTaskProviderError extends Error {
  constructor(readonly status: number, options?: ErrorOptions) {
    super('Cloudflare task machine unavailable', options)
  }
}
async function post(path: string, body: unknown, signal?: AbortSignal) {
  const response = await request(path, body, signal).catch(cause => { throw new CloudflareTaskProviderError(503, { cause }) })
  if (!response.ok) {
    await response.body?.cancel()
    throw new CloudflareTaskProviderError(response.status)
  }
  return response
}

// Only the trusted Node host has the interceptor capability. Every request
// includes the immutable owner/workspace/task/repository/run/operation tuple.
const binding: TaskWorkspaceBinding = {
  async spawn(grant, options) {
    const socket = new WebSocket('ws://task-machine.internal/v1/process', { headers: { authorization: token() } })
    const handshake = setTimeout(() => socket.close(), 70_000)
    handshake.unref()
    const remote = newWebSocketRpcSession<Spawn>(socket as unknown as globalThis.WebSocket)
    try {
      const proc = await remote.spawn(grant, options)
      // wait can precede consumer reads. Keep the socket open until the
      // output channels drain; EOF/kill/connection loss stay provider-owned.
      let channels = 2, settled = false
      const release = () => { if (settled && channels === 0) socket.close() }
      const follow = (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader()
        let finished = false
        const finish = () => { if (!finished) { finished = true; channels--; release() } }
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try { const chunk = await reader.read(); if (chunk.done) { finish(); controller.close() } else controller.enqueue(chunk.value) }
            catch (error) { finish(); controller.error(error) }
          },
          async cancel(reason) { try { await reader.cancel(reason) } finally { finish() } },
        })
      }
      const done = Promise.resolve(proc.handle.wait())
      const markSettled = () => { settled = true; release() }
      const doneSettled = done.then(markSettled, markSettled)
      return {
        pid: proc.pid, stdout: follow(proc.stdout), stderr: follow(proc.stderr), ...(proc.stdin ? { stdin: proc.stdin } : {}),
        handle: { wait: () => doneSettled.then(() => done), kill: async () => { await proc.handle.kill() } },
      }
    } catch (error) { socket.close(); throw error } finally { clearTimeout(handshake) }
  },
  async readFile(grant, path) {
    const r = await post('read-file', { grant, path })
    return r.status === 204 ? null : new Uint8Array(await r.arrayBuffer())
  },
  async writeFile(grant, path, bytes) { await (await post('write-file', { grant, path, base64: Buffer.from(bytes).toString('base64') })).body?.cancel() },
  async removePath(grant, path, options) { await (await post('remove-path', { grant, path, ...options })).body?.cancel() },
  async park(grant) { await (await post('park', { grant })).body?.cancel() },
}

type Archive = NonNullable<Awaited<ReturnType<typeof loadTaskWorkspaceArchive>>>

export async function openOwnedCloudflareTaskMachine(pool: Pool, actor: TaskMachineActor, runId: string,
  archive?: Archive, signal = AbortSignal.timeout(120_000), reserved?: BlueprintGrant,
) {
  return withSponsoredTaskGrant(pool, actor, runId, async (initial, assignment) => {
    if (reserved && !isDeepStrictEqual(reserved, assignment)) throw Error('Task machine lease changed')
    const authorized = <T>(operation: (grant: TaskMachineGrant) => Promise<T>) =>
      withSponsoredTaskGrant(pool, actor, runId, (grant, current) => {
        if (grant.operationId !== initial.operationId || !isDeepStrictEqual(assignment, current))
          throw Error('Task machine lease changed')
        return operation(grant)
      })
    const portable = archive ? portableTaskWorkspaceReceiptSchema.parse({ size: archive.manifest.size, sha256: archive.manifest.sha256, headSha: archive.manifest.headSha }) : undefined
    if (portable && initial.requiredCheckpoint) throw Error('Original task checkpoint is required')
    const grant = portable ? { ...initial, portableWorkspace: portable } : initial
    const opened = await (await post('open', { grant }, signal)).json()
    if (opened.state !== 'running' || typeof opened.instanceId !== 'string' || !/^[0-9a-f]{64}$/.test(opened.instanceId)) {
      throw Error('Cloudflare did not acknowledge the task machine')
    }
    if (initial.requiredCheckpoint && (opened.restored !== true || opened.instanceId !== initial.requiredCheckpoint.instanceId)) {
      throw Error('Original task checkpoint is unavailable')
    }
    if (portable && archive) {
      const response = await fetch(origin + '/v1/stage-portable-archive', {
        method: 'POST', redirect: 'error', cache: 'no-store', signal,
        headers: { authorization: token(), 'content-type': 'application/octet-stream',
          'x-mikka-task-grant': Buffer.from(JSON.stringify(grant)).toString('base64') },
        body: archive.stream, duplex: 'half',
      } as RequestInit & { duplex: 'half' })
      if (!response.ok) {
        await response.body?.cancel()
        throw Error('Cloudflare did not stage the portable task workspace')
      }
      const staged = portableTaskWorkspaceReceiptSchema.parse(await response.json())
      if (staged.size !== portable.size || staged.sha256 !== portable.sha256 || staged.headSha !== portable.headSha)
        throw Error('Cloudflare task workspace receipt changed')
    }
    // The authorized grant never crosses the public API. Cleanup may release
    // the original lease after membership or the Run was revoked.
    const connection = cloudflareTaskConnection({
      spawn: (_, options) => authorized(g => binding.spawn(g, options)),
      readFile: (_, path) => authorized(g => binding.readFile(g, path)),
      writeFile: (_, path, bytes) => authorized(g => binding.writeFile(g, path, bytes)),
      removePath: (_, path, options) => authorized(g => binding.removePath(g, path, options)),
      park: () => binding.park(initial),
    }, initial)
    return { connection, instanceId: opened.instanceId as string, portableWorkspace: portable }
  })
}

export async function readCloudflareComputeMeter(grant: TaskMachineGrant, index: number, rollover: boolean) {
  const result: unknown = await (await post('compute-meter', { grant, index, rollover }, AbortSignal.timeout(8_000))).json()
  return result
}

/** Read the same immutable, writer-free guest file twice. Reject credentials
 * and verify its receipt before the caller uploads any bytes to Mikka R2. */
export async function captureOwnedCloudflareTaskWorkspace(pool: Pool, actor: TaskMachineActor,
  runId: string, operationId: string, worktreeRunId: string, mask: Masker, signal: AbortSignal) {
  const grant = { ...await releaseGrant(pool, actor, runId, operationId), archiveOnly: true }
  const id = randomUUID()
  const call = (operation: 'capture' | 'read' | 'delete', abort: AbortSignal) =>
    post('portable-archive', { grant, operation, id, ...(operation === 'capture' ? { worktreeRunId } : {}) }, abort)
  const dispose = async () => { await (await call('delete', AbortSignal.timeout(5000))).body?.cancel() }
  try {
    const receipt = portableTaskWorkspaceReceiptSchema.parse(await (await call('capture', signal)).json())
    const read = async () => {
      const { body } = await call('read', signal)
      if (!body) throw Error('Cloudflare task workspace archive is unavailable')
      return body
    }
    return { manifest: { id, ...receipt }, stream: await openVerifiedWorkspaceArchive(read, receipt, mask), dispose }
  } catch (error) {
    await dispose().catch(disposeError => {
      console.warn('[cloudflare-task-bridge] failed to dispose portable archive', { runId, causes: causeFields(disposeError) })
    })
    throw error
  }
}

export async function releaseOwnedCloudflareTaskMachine(db: Pick<PoolClient, 'query'>, actor: TaskMachineActor, runId: string, operationId: string) {
  const grant = await releaseGrant(db, actor, runId, operationId)
  const status = await (await post('status', { grant })).json()
  if (status.state === 'absent' && !grant.metered) return null
  const receipt = status.state === 'stopped' ? status : await (await post('park', { grant })).json()
  if (grant.metered && receipt.state === 'absent') return null
  if (receipt.state !== 'stopped' || !receipt.stoppedAt) throw Error('Cloudflare task stop unconfirmed')
  if (receipt.outcome !== 'settled' || typeof receipt.instanceId !== 'string' ||
      typeof receipt.checkpoint?.id !== 'string' || typeof receipt.checkpoint.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(receipt.instanceId) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(receipt.checkpoint?.id) ||
      !/^[0-9a-f]{64}$/.test(receipt.checkpoint?.sha256)) return null
  return { instanceId: receipt.instanceId as string, id: receipt.checkpoint.id as string, sha256: receipt.checkpoint.sha256 as string }
}

/** Re-opens the same grant with its later, paid deadline: the DO extends the lease and its alarm. */
export function extendOwnedTaskMachine(pool: Pool, actor: TaskMachineActor, runId: string, operationId: string) {
  return withSponsoredTaskGrant(pool, actor, runId, async grant => {
    if (grant.operationId !== operationId) throw Error('Cloudflare task machine lease changed')
    const opened = await (await post('open', { grant })).json()
    if (opened.state !== 'running') throw Error('Cloudflare task is no longer running')
  })
}

export function confirmOwnedTaskMachine(pool: Pool, actor: TaskMachineActor, runId: string) {
  return withSponsoredTaskGrant(pool, actor, runId, async grant => {
    const status = await (await post('status', { grant })).json()
    if (status.state !== 'running') throw Error('Cloudflare task is no longer running')
  })
}
