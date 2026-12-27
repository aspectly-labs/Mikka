import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'

const root = fileURLToPath(new URL('../', import.meta.url))

test('registry-installed tarball runs its CLI and a real mock-daemon git task without workspace dependencies', { timeout: 240_000 }, async () => {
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
  execFileSync(installedCommand, ['daemon', 'login', '--token', token, '--data-dir', data], { cwd: temporary, env: runtimeEnv, stdio: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' })
  assert.equal(JSON.parse(await readFile(join(data, 'device.json'), 'utf8')).credential, token)
  // These child scripts are resolved relative to bundled entries at runtime.
  for (const asset of ['mikka-mcp.mjs', 'mikka-mcp-context.mjs', 'mcp-stdio-launcher.mjs', 'computer/proxy.mjs', 'computer/driver.mjs', 'fixtures/success-edit.jsonl']) {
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
  const output = execFileSync(process.execPath, [join(root, 'test/package-runtime.mjs'), installed, temporary], { cwd: installation, env: runtimeEnv, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL' })
  assert.match(output, /PACKAGED_DAEMON_STDIO_MCP_CHECK_PASSED/)
  assert.match(output, /PACKAGED_MOCK_DAEMON_GIT_TASK_PASSED/)
  assert.ok(!output.includes(token))
  console.log(JSON.stringify({ package: manifest.name, version: manifest.version,
    tarballSha256: createHash('sha256').update(await readFile(join(temporary, packed.filename))).digest('hex'),
    retained: { buildDirectory: buildPath, fixtureDirectory: temporary, tarball: join(temporary, packed.filename), installation, dataDirectory: data },
    installedFrom: 'local tarball with fresh public-registry dependencies', runtime: 'packaged mock daemon and real local-bare git task',
    realProvider: false, published: false }))
})
