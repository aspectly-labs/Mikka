import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { tsImport } from 'tsx/esm/api'
import { copyLocalOutput, packageDeviceEve } from '../scripts/package-local.mjs'
import { serveDaemonRun } from './daemon-http.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

test('local Eve package materializes dependency links and refuses host files and runtime state', { skip: process.platform !== 'linux' }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'mikka-local-package-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const source = join(temporary, 'source'), destination = join(temporary, 'image')
  const modules = join(source, 'server/node_modules')
  await mkdir(join(modules, '.nf3/pg'), { recursive: true })
  await writeFile(join(modules, '.nf3/pg/index.js'), 'module.exports = {}')
  await symlink(join(modules, '.nf3/pg'), join(modules, 'pg'))
  await copyLocalOutput(source, destination)
  const packaged = join(destination, 'server/node_modules/pg')
  assert.equal(await realpath(packaged), packaged)
  assert.equal(await readFile(join(packaged, 'index.js'), 'utf8'), 'module.exports = {}')
  await symlink(temporary, join(source, 'host'))
  await assert.rejects(copyLocalOutput(source, join(temporary, 'unsafe')), /LOCAL_EXTERNAL_LINK_FORBIDDEN/)
  await rm(join(source, 'host'))
  for (const name of ['.env.local', '.workflow-data', 'installation-secrets.json']) {
    await writeFile(join(source, name), '')
    await assert.rejects(copyLocalOutput(source, join(temporary, 'unsafe-' + name)), /LOCAL_RUNTIME_STATE_FORBIDDEN/)
    await rm(join(source, name))
  }
})

test('only a local-world Eve artifact can become the device package', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'mikka-only-eve-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const source = join(temporary, 'source'), out = join(temporary, 'out')
  await mkdir(join(source, 'server'), { recursive: true })
  await mkdir(join(source, '.eve/compile'), { recursive: true })
  await writeFile(join(source, 'server/index.mjs'), 'export {}')
  await writeFile(join(source, '.eve/compile/compiled-agent-manifest.json'), '{}')
  const manifest = { version: 1, eve: '1.9.0', preset: 'node-server', revision: 'a'.repeat(40) }
  const file = join(source, 'mikka-eve-build.json')
  await writeFile(file, JSON.stringify({ ...manifest, world: '@workflow/world-postgres' }))
  await assert.rejects(packageDeviceEve(source, out), /LOCAL_EVE_BUILD_REQUIRED/)
  await writeFile(file, JSON.stringify(manifest))
  await packageDeviceEve(source, out)
  assert.equal(await readFile(join(out, 'mikka-local/eve/server/index.mjs'), 'utf8'), 'export {}')
  assert.deepEqual(await readdir(join(out, 'mikka-local')), ['eve'])
})

test('registry-installed tarball runs its CLI and a real mock-daemon git task without workspace dependencies', { timeout: 240_000 }, async t => {
  const buildDirectory = process.env.MIKKA_DAEMON_DIST_DIR
  if (!buildDirectory || !isAbsolute(buildDirectory)) throw new Error('MIKKA_DAEMON_DIST_DIR must name the exact absolute build directory')
  const buildPath = await realpath(buildDirectory)
  const temporary = await mkdtemp(join(root, '.retained-package-test-'))
  console.log(`Retained package fixture directory: ${temporary}`)
  const scratch = join(temporary, 'tmp')
  await mkdir(scratch)
  // Preserve the managed network proxy/CA, but never pass registry tokens,
  // user npm config, model credentials, NODE_PATH or a TypeScript loader.
  const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: scratch, TMP: scratch, TEMP: scratch }
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const userConfig = join(temporary, 'user.npmrc'), globalConfig = join(temporary, 'global.npmrc')
  await Promise.all([writeFile(userConfig, ''), writeFile(globalConfig, '')])
  const npmOptions = ['--userconfig', userConfig, '--globalconfig', globalConfig, '--cache', join(temporary, 'npm-cache'), '--registry', 'https://registry.npmjs.org']
  const packed = JSON.parse(execFileSync('npm', ['pack', buildPath, '--json', '--ignore-scripts', '--pack-destination', temporary, ...npmOptions], { cwd: temporary, encoding: 'utf8', env, timeout: 30_000, killSignal: 'SIGKILL' }))[0]
  assert.ok(packed.files.length > 10)
  assert.ok(packed.files.some(file => file.path === 'THIRD_PARTY_NOTICES.md'))
  assert.ok(packed.files.every(file => !file.path.endsWith('.ts') && !file.path.startsWith('node_modules/')))
  const installation = join(temporary, 'installation')
  await mkdir(installation)
  await writeFile(join(installation, 'package.json'), JSON.stringify({ private: true }))
  execFileSync('npm', ['install', join(temporary, packed.filename), '--prefix', installation, '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', ...npmOptions], { encoding: 'utf8', cwd: installation, env, timeout: 120_000, killSignal: 'SIGKILL' })
  const sourceManifest = JSON.parse(await readFile(join(buildPath, 'package.json'), 'utf8'))
  const installed = join(installation, 'node_modules', sourceManifest.name)
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@aspectlylabs/mikka')
  assert.equal(manifest.private, false)
  if (process.env.RELEASE_EXPECTED_SHA) assert.equal(manifest.gitHead, process.env.RELEASE_EXPECTED_SHA)
  const { DAEMON_VERSION } = await import(pathToFileURL(join(installed, 'paths.js')).href)
  assert.equal(DAEMON_VERSION, manifest.version)
  assert.equal(manifest.bin.mikka, './mikka.js')
  assert.ok(!manifest.dependencies['@mikka/protocol'])
  assert.ok(!manifest.dependencies['@modelcontextprotocol/sdk'])
  assert.ok(!manifest.dependencies.tsx)
  assert.match(await readFile(join(installed, 'THIRD_PARTY_NOTICES.md'), 'utf8'), /## @modelcontextprotocol\/sdk@/)
  assert.ok(Object.values(manifest.dependencies).every(version => !version.startsWith('workspace:')))
  for (const path of Object.values(manifest.exports)) assert.ok((await readFile(join(installed, path))).length > 0)
  // Bundled code finds its helper scripts beside itself; each one must ship.
  for (const entry of ['mikka.js', 'main.js', 'cli.js']) {
    const code = await readFile(join(installed, entry), 'utf8')
    for (const [, sibling] of code.matchAll(/new URL\(\s*["'](\.\/[\w./-]+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
      assert.ok((await readFile(join(installed, sibling))).length > 0, `${entry} needs ${sibling} in the package`)
    }
  }
  // Check actual npm resolution, including on case-insensitive filesystems:
  // every runtime dependency must resolve inside this fresh installation.
  const requireInstalled = createRequire(join(installed, 'package.json'))
  for (const dependency of Object.keys(manifest.dependencies)) {
    const dependencyPath = await realpath(requireInstalled.resolve(dependency))
    assert.ok(dependencyPath.startsWith((await realpath(installation)) + sep))
  }
  const runtimeEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', NODE_ENV: 'test', MIKKA_TEST_MODE: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: userConfig, TMPDIR: scratch, TMP: scratch, TEMP: scratch }
  const command = join(installed, 'mikka.js')
  const help = execFileSync(process.execPath, [command, '--help'], { encoding: 'utf8', cwd: temporary, env: runtimeEnv, timeout: 20_000, killSignal: 'SIGKILL' })
  assert.match(help, /mikka daemon login/)
  const installedCommand = join(installation, 'node_modules', '.bin', 'mikka')
  const installedHelp = execFileSync(installedCommand, ['--help'], { encoding: 'utf8', cwd: temporary, env: runtimeEnv, timeout: 20_000, killSignal: 'SIGKILL' })
  assert.match(installedHelp, /mikka daemon login/)
  const data = join(temporary, 'data')
  const token = `orv_${'t'.repeat(43)}`
  // These child scripts are resolved relative to bundled entries at runtime.
  for (const asset of ['mikka-mcp.mjs', 'mcp-stdio-launcher.mjs', 'computer/proxy.mjs', 'computer/driver.mjs', 'fixtures/success-edit.jsonl']) {
    assert.ok((await readFile(join(installed, asset))).length > 0)
  }
  execFileSync(process.execPath, [join(root, 'scripts/build-cloud-worker.mjs')], { cwd: root, env: runtimeEnv, timeout: 30_000, killSignal: 'SIGKILL' })
  for (const directory of [installed, join(root, 'dist/cloud')]) {
    const handoff = join(await mkdtemp(join(scratch, 'mcp-')), 'handoff.json')
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'submit', arguments: { summary: 'Packaged MCP submission' } } },
    ].map(request => JSON.stringify(request)).join('\n') + '\n'
    const replies = execFileSync(process.execPath, [join(directory, 'mikka-mcp.mjs'), '--handoff', handoff], {
      cwd: temporary, env: runtimeEnv, input: requests, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    }).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(replies.find(reply => reply.id === 2)?.result.tools.some(tool => tool.name === 'submit'))
    assert.equal(replies.find(reply => reply.id === 3)?.result.isError, undefined)
    const submitted = JSON.parse(await readFile(handoff, 'utf8'))
    assert.equal(submitted.kind, 'submit')
    assert.equal(submitted.summary, 'Packaged MCP submission')
  }
  // Only the parent owns the fixture and TypeScript loader. The plain Node
  // child uses the installed transport, signed in to the fixture server by the packaged CLI.
  const { MemoryServer } = await tsImport('./memory-server.ts', import.meta.url)
  const server = new MemoryServer('package-device')
  const bare = join(temporary, 'origin.git')
  const runId = server.queueRun(server.deviceId, {
    issueId: 'package-issue', repoId: 'package-record-only', remoteUrl: pathToFileURL(bare).href,
    harness: 'mock', prompt: 'Add the mock usage note', fixture: 'success-edit',
    verifyCommand: 'git diff --check', pushBranch: 'mikka/package-1',
    policyRevision: 'a'.repeat(64),
    policy: { permissions: { install_dependency: 'deny', write_outside_repo: 'deny', git_push: 'allow', network: 'deny' }, networkAllow: [] },
  })
  const mcpScript = join(temporary, 'mcp-settings.mjs'), mcpCalls = join(temporary, 'mcp-calls')
  await copyFile(new URL('./fakes/mcp-settings.mjs', import.meta.url), mcpScript)
  const mcpCommand = { id: randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    server: { name: 'mcp_packaged_fixture', transport: 'stdio', command: process.execPath, args: [mcpScript], cwd: temporary,
      env: { SERVICE_TOKEN: 'synthetic-packaged-mcp-credential', MCP_TEST_RECORD: mcpCalls } } }
  const api = await serveDaemonRun(server.link(), server.deviceId, runId, token, [mcpCommand])
  t.after(api.close)
  await promisify(execFile)(installedCommand, ['daemon', 'login', '--server', api.origin, '--token', token, '--data-dir', data], { cwd: temporary, env: runtimeEnv, stdio: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' })
  const profile = JSON.parse(await readFile(join(data, 'device.json'), 'utf8'))
  assert.equal(profile.credential, token)
  assert.equal(profile.serverUrl, api.origin)
  assert.ok(profile.ownerId)
  const { stdout: output } = await promisify(execFile)(process.execPath,
    [join(root, 'test/package-runtime.mjs'), installed, temporary, api.origin, runId],
    { cwd: installation, env: runtimeEnv, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL' })
  assert.deepEqual(server.reports.flatMap(report => report.mcpChecks ?? []),
    [{ id: mcpCommand.id, status: 'connected', tools: [{ name: 'read_docs', description: 'Read [redacted]' }] }])
  assert.deepEqual((await readFile(mcpCalls, 'utf8')).trim().split('\n'), ['initialize', 'notifications/initialized', 'tools/list'])
  console.log('PACKAGED_DAEMON_STDIO_MCP_CHECK_PASSED')
  const report = server.runs.get(runId).completion.report
  assert.equal(report.verify.status, 'passed')
  assert.equal(report.publish.pushed, true)
  assert.equal(report.publish.branch, 'mikka/package-1')
  assert.match(report.publish.commit, /^[a-f0-9]{40}$/)
  assert.equal(execFileSync('git', ['rev-parse', 'refs/heads/mikka/package-1'], { cwd: bare, env: runtimeEnv, encoding: 'utf8' }).trim(), report.publish.commit)
  assert.equal(server.repos.size, 0)
  assert.match(output, /PACKAGED_MOCK_DAEMON_GIT_TASK_PASSED/)
  assert.ok(!output.includes(token))
  console.log(JSON.stringify({ package: manifest.name, version: manifest.version,
    tarballSha256: createHash('sha256').update(await readFile(join(temporary, packed.filename))).digest('hex'),
    retained: { buildDirectory: buildPath, fixtureDirectory: temporary, tarball: join(temporary, packed.filename), installation, dataDirectory: data },
    installedFrom: 'local tarball with fresh public-registry dependencies', runtime: 'packaged mock daemon and real local-bare git task',
    realProvider: false, published: false }))
})
