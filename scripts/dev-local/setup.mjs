// The owning stack has the API's sealing keys. A private socket lets an
// attached runner request setup without sharing credentials with the fakes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { assertDevLocal } from './guard.mjs'

const root = resolve(import.meta.dirname, '../..')
const target = z.object({ ownerId: z.string().regex(/^[^\0]+$/), workspaceId: z.uuid() })

export async function startLocalSetup(env) {
  assertDevLocal(env)
  if (env.MIKKA_DEV_SKIP_MODEL_SETUP === '1') return
  const directory = await mkdtemp(join(tmpdir(), 'mikka-fixture-'))
  const socketPath = join(directory, 'setup.sock')
  const shutdown = new AbortController()
  const server = createServer((req, res) => {
    const parsed = target.safeParse(Object.fromEntries(new URLSearchParams(req.url.slice(1))))
    if (req.method !== 'POST' || !parsed.success) return res.writeHead(400).end()
    const { ownerId, workspaceId } = parsed.data
    execFile(process.execPath, ['--import', './tests/support/server-only.mjs', '--import', 'tsx',
      'scripts/dev-local/seed-model-keys.ts', ownerId, workspaceId],
    { cwd: root, env, timeout: 90_000, signal: shutdown.signal }, error => {
      // Provider and database errors can contain credentials. Keep them out of logs.
      res.writeHead(error ? 500 : 204).end()
    })
  })
  await once(server.listen(socketPath), 'listening')
  return { socketPath, async close() {
    shutdown.abort()
    server.close()
    await rm(directory, { recursive: true, force: true })
  } }
}

async function setup({ setupSocket }, ownerId, workspaceId, signal) {
  assert.ok(setupSocket, 'Start dev:local with model setup enabled')
  const path = '/?' + new URLSearchParams({ ownerId, workspaceId })
  const req = request({ socketPath: setupSocket, path, method: 'POST', signal })
  const [response] = await once(req.end(), 'response')
  response.resume()
  assert.equal(response.statusCode, 204, 'Local fixture setup failed. Check the owner, workspace and dev:local services.')
}

export async function setupLocalAccount(runtime, account, signal) {
  const response = await account.request('/api/workspace/switcher', { signal })
  assert.ok(response.ok, 'Cannot read the leased account workspace')
  const { currentAccountId, workspace } = await response.json()
  assert.equal(currentAccountId, account.userId, 'Local fixture account mismatch')
  await setup(runtime, currentAccountId, workspace.id, signal)
  return workspace.id
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [ownerId, workspaceId] = process.argv.slice(2)
  assert.ok(ownerId && workspaceId, 'Usage: node scripts/dev-local/setup.mjs ACCOUNT_ID WORKSPACE_ID')
  const runtime = JSON.parse(await readFile(join(root, '.cache/dev-local/runtime.json'), 'utf8'))
  await setup(runtime, ownerId, workspaceId, AbortSignal.timeout(95_000))
  console.log('Local fixture ready')
}
