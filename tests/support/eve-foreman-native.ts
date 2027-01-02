import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { watch } from 'node:fs'
import { dirname, join } from 'node:path'
import { driveThreadForeman, stopThreadForeman } from '../../lib/eve/foreman/driver'
import type { ThreadForemanInput } from '../../lib/eve/foreman/contract'

// The compiled test host substitutes only the admitted application rows and
// model provider. It runs the production channel, delivery, hooks and driver.
export async function prepareForemanFixture(root: string, fixture: string) {
  await mkdir(join(fixture, 'lib/eve/foreman'), { recursive: true })
  await mkdir(join(fixture, 'lib/genui'), { recursive: true })
  await mkdir(join(fixture, 'lib/secrets'), { recursive: true })
  for (const file of ['apps/eve/agent/channels/thread-foreman.ts', 'lib/factory/core-blueprint.json',
    'lib/genui/mcp-app.ts', 'lib/genui/schema.ts', 'lib/secrets/mask.ts',
    ...['cards', 'contract', 'session', 'channel', 'model', 'stream-parser', 'host', 'device'].map(name => 'lib/eve/foreman/' + name + '.ts')])
    await writeFile(join(fixture, file), await readFile(join(root, file)))
  await mkdir(join(fixture, 'lib/threads'), { recursive: true })
  await writeFile(join(fixture, 'lib/threads/foreman-home.ts'), `export function waitForBotAnswer(){throw Error('Public Bot interaction forbidden')}`)
  await writeFile(join(fixture, 'lib/eve/foreman/device-model.ts'), `export function deviceForemanModel(){throw Error('Device provider forbidden')}`)
  await writeFile(join(fixture, 'lib/eve/product-rpc.ts'), `
    import { appendFile, readFile, writeFile } from 'node:fs/promises'
    import { join } from 'node:path'
    const path = input => join(process.env.FIXTURE_BINDINGS, input.attemptId)
    export function discoverProductCatalogue() { throw Error('Real product catalogue forbidden') }
    export async function productRpc(scope, operation) {
      if (operation.operation !== 'threadForeman' || scope.surface !== 'factory') throw Error('Real business effects forbidden')
      const { ownerId, workspaceId, botId } = scope
      const { threadId, attemptId, action } = operation
      const input = { ownerId, workspaceId, botId, threadId, attemptId }
      const row = JSON.parse(await readFile(path(input), 'utf8'))
      if (Object.keys(input).some(k => input[k] !== row.input[k])) throw Error('foreign scope')
      if (action.kind === 'read') {
        if (row.sessionId && row.sessionId !== action.sessionId) throw Error('foreign session')
        return row
      }
      const { sessionId, result } = action
      if (action.kind === 'bind') {
        if (row.sessionId && row.sessionId !== sessionId) throw Error('changed scope')
        return writeFile(path(input), JSON.stringify({...row, sessionId}))
      }
      if (row.sessionId !== sessionId) throw Error('changed session')
      if (action.kind === 'stream') {
        await appendFile(path(input)+'.stream', JSON.stringify(action.chunks)+'\\n')
        return { ok: true }
      }
      if (row.message === 'detail') await appendFile(join(process.env.FIXTURE_BINDINGS, 'foreman-finished'), '1')
      await writeFile(path(input)+'.out', JSON.stringify({sessionId, result}), { flag:'wx' })
    }
  `)
}

async function readReceipt(file: string) {
  const changes = watch(dirname(file))
  const signal = AbortSignal.timeout(20_000)
  try {
    while (true) {
      const changed = new Promise<void>((resolve, reject) => {
        changes.once('change', () => resolve())
        signal.onabort = () => reject(signal.reason)
      })
      const result = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      if (result) return result
      await changed
    }
  } finally { changes.close(); signal.onabort = null }
}

export async function verifyForemanFixture(fixture: string, { ownerId, workspaceId, botId }: Omit<ThreadForemanInput, 'threadId' | 'attemptId'>) {
  const turn = async (threadId: string, message: string, sessionId: string | null = null) => {
    const input = { ownerId, workspaceId, botId, threadId, attemptId: randomUUID() }
    const file = join(fixture, 'bindings', input.attemptId)
    const runtime = { harness: 'ai_sdk', model: 'thread-foreman', effort: 'high' }
    await writeFile(file, JSON.stringify({ input, message, runtime, sessionId, stopRequested: message === 'pre-stopped' }))
    await driveThreadForeman(input)
    if (message === 'detail') await driveThreadForeman(input)
    if (message === 'slow') {
      await readReceipt(join(fixture, 'bindings', 'foreman-started'))
      await stopThreadForeman(input)
    }
    return JSON.parse(await readReceipt(file + '.out'))
  }
  const id = randomUUID()
  const first = await turn(id, 'detail')
  assert.deepEqual(first.result, { kind: 'question', text: 'Which project?' })
  const second = await turn(id, 'project', first.sessionId)
  assert.equal(second.sessionId, first.sessionId)
  assert.deepEqual(second.result, { kind: 'execution', text: 'Update project' })
  assert.equal(await readFile(join(fixture, 'bindings', 'foreman-detail'), 'utf8'), '1')
  assert.equal(await readFile(join(fixture, 'bindings', 'foreman-finished'), 'utf8'), '1')
  const other = await turn(randomUUID(), 'project')
  assert.notEqual(other.sessionId, first.sessionId)
  assert.deepEqual(other.result, { kind: 'answer', text: 'Separate context' })
  assert.deepEqual((await turn(randomUUID(), 'pre-stopped')).result, { kind: 'cancelled', text: '' })
  assert.deepEqual((await turn(randomUUID(), 'slow')).result, { kind: 'cancelled', text: '' })
}
