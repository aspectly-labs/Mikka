import assert from 'node:assert/strict'
import { Agent } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build, createDevServer, createNitro, prepare } from 'nitro/builder'
import { apiProxyOptions } from '../scripts/dev-http.mjs'
import {
  configureDevelopmentWorker,
  DEV_LOOPBACK_NODE_SERVER_OPTIONS,
  developmentWorkerReady,
} from '../scripts/dev.mjs'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
const frontendRequire = createRequire(join(repository, 'apps/frontend/package.json'))
const { createServer } = await import(pathToFileURL(frontendRequire.resolve('vite')).href)

// Real TCP, Vite proxyAgent, Nitro loopback listener, env-runner httpxy Agent
// and Nitro dev worker. Proves pooled loopback keep-alive sockets survive past
// Node's 5s default http.Server.keepAliveTimeout without ECONNRESET -> 500/502.
test('Vite and Nitro loopback dev servers preserve pooled keep-alive sockets past 5s without HTTP 500/502', { timeout: 60_000 }, async () => {
  await mkdir(join(repository, '.cache'), { recursive: true })
  const directory = await mkdtemp(join(repository, '.cache/dev-keepalive-'))
  const entry = join(directory, 'entry.mjs')
  await writeFile(entry, `import { defineHandler } from 'nitro';
const barriers = new Map();
export default defineHandler(async event => {
  const url = new URL(event.req.url);
  const barrier = url.searchParams.get('barrier');
  if (barrier) {
    let pair = barriers.get(barrier);
    if (!pair) {
      pair = { count: 0, gate: Promise.withResolvers() };
      barriers.set(barrier, pair);
    }
    pair.count += 1;
    if (pair.count >= 2) {
      barriers.delete(barrier);
      pair.gate.resolve();
    }
    await pair.gate.promise;
  }
  const socket = event.req.runtime?.node?.req?.socket;
  return {
    keepAliveTimeout: socket?.server?.keepAliveTimeout ?? null,
    remotePort: socket?.remotePort ?? null,
  };
});\n`, { mode: 0o600 })

  const proxyAgent = new Agent({ keepAlive: true, maxSockets: 16, maxTotalSockets: 16, maxFreeSockets: 16 })
  let nitro, vite, worker
  try {
    nitro = await createNitro({
      rootDir: directory,
      workspaceDir: repository,
      dev: true,
      preset: 'nitro-dev',
      builder: 'rolldown',
      logLevel: 0,
      buildDir: join(directory, 'build'),
      output: { dir: join(directory, 'output') },
      routes: { '/**': entry },
      serveStatic: false,
      publicAssets: [],
      imports: false,
    }, { dotenv: false })
    configureDevelopmentWorker(nitro, 'export {}\n')
    const api = createDevServer(nitro)
    worker = developmentWorkerReady(api)
    const compiled = Promise.withResolvers()
    void compiled.promise.catch(() => {})
    nitro.hooks.hookOnce('dev:reload', () => compiled.resolve())
    nitro.hooks.hookOnce('dev:error', error => compiled.reject(error))
    const listener = api.listen({ port: 0, hostname: '127.0.0.1', node: DEV_LOOPBACK_NODE_SERVER_OPTIONS })
    await listener.ready()
    assert.equal(listener.node?.server?.keepAliveTimeout, 0, 'Nitro loopback listener must disable Node 5s keepAliveTimeout')
    await prepare(nitro)
    await build(nitro)
    await compiled.promise
    await worker.wait(AbortSignal.timeout(30_000))

    vite = await createServer({
      configFile: false,
      root: directory,
      base: '/mikka/',
      appType: 'custom',
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: true,
        open: false,
        cors: false,
        proxy: apiProxyOptions(listener.url, proxyAgent),
      },
    })
    await vite.listen()
    const address = vite.httpServer.address()
    assert.ok(address && typeof address !== 'string')
    const origin = `http://127.0.0.1:${address.port}`

    const call = async path => {
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10_000),
      })
      assert.equal(response.status, 200, `expected 200 for ${path}, got ${response.status}`)
      return response.json()
    }

    // Overlap two POSTs so both Vite's proxyAgent and env-runner's httpxy Agent
    // place two distinct keep-alive sockets into their free pools.
    const round1 = await Promise.all([
      call('/mikka/api/rpc?barrier=round1'),
      call('/mikka/api/rpc?barrier=round1'),
    ])
    for (const item of round1) {
      assert.equal(item.keepAliveTimeout, 0, 'Nitro dev worker must disable Node 5s keepAliveTimeout')
      assert.equal(typeof item.remotePort, 'number')
    }
    const round1Ports = new Set(round1.map(item => item.remotePort))
    assert.equal(round1Ports.size, 2, 'two concurrent requests must populate two pooled worker sockets')

    // Wait strictly past Node's default 5s http.Server.keepAliveTimeout.
    await delay(5_200)

    // Both pooled sockets must remain alive and reusable without ECONNRESET -> 500/502.
    const round2 = await Promise.all([
      call('/mikka/api/rpc?barrier=round2'),
      call('/mikka/api/rpc?barrier=round2'),
    ])
    for (const item of round2) {
      assert.equal(item.keepAliveTimeout, 0)
      assert.ok(round1Ports.has(item.remotePort), `expected reused worker socket from ${[...round1Ports]}, got ${item.remotePort}`)
    }
    const followUp = await call('/mikka/api/rpc')
    assert.ok(round1Ports.has(followUp.remotePort), 'sequential follow-up must reuse the pooled keep-alive socket')
  } finally {
    worker?.dispose()
    const closeStart = Date.now()
    try { await nitro?.close() }
    finally {
      try { await vite?.close() }
      finally {
        proxyAgent.destroy()
        await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      }
    }
    assert.ok(Date.now() - closeStart < 10_000, 'closing loopback dev servers with idle keep-alive sockets must not hang')
  }
})
