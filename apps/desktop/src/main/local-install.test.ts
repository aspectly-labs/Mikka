import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installFailure, InstallProcessError, nodeDiscoveryScript } from './local-install'
import { OFFICIAL_SERVER } from './server-policy'
import { runProcess, LocalInstaller } from './ssh-install'

test('installation failure keeps complete output beyond the old 4 KB stderr tail', async () => {
  const rootCause = 'npm error code EACCES: /usr/local/lib/node_modules/@aspectlylabs'
  const warning = 'npm warn deprecated @opentelemetry/core@2.12.0\n'.repeat(200)
  let failure: unknown
  try { await runProcess(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(rootCause + '\n' + warning)});process.exit(1)`]) } catch (error) { failure = error }
  assert.ok(failure instanceof InstallProcessError)
  assert.equal(failure.stderr, rootCause + '\n' + warning)
  assert.deepEqual(installFailure(failure, 'install'), { code: 'installer_failed', cause: 'npm_permission', remedy: 'check_user_directory' })
  assert.equal(installFailure(new Error('npm error EACCES ~/.npm/_cacache is root-owned'), 'install').cause, 'npm_cache_permission')
})

test('local install uses its own npm prefix and cache and preserves the selected Node for service/login without shell status polling', async t => {
  const calls: string[] = []
  let statusReads = 0
  const installer = new LocalInstaller(
    ownerId => ({ ownerId, serverUrl: OFFICIAL_SERVER, dataDir: '/tmp/test-profile' }),
    async () => 'synthetic-grant',
    async id => id === 'owned-device',
    'prod',
    async (_command, args) => {
      const script = args.at(-1)!
      calls.push(script)
      if (script.includes('MIKKA_NODE_BIN=')) return 'MIKKA_NODE_BIN=/opt/homebrew/opt/node@22/bin'
      return ''
    },
    '/home/installer fixture',
    undefined,
    async () => { statusReads++; return { server: 'online', deviceId: 'owned-device' } },
  )
  await installer.start('owner', 'install')
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  const install = calls.find(command => command.includes('npm install'))!
  assert.match(install, /--cache '\/home\/installer fixture\/\.mikka\/npm-cache'/)
  assert.match(install, /--prefix '\/home\/installer fixture\/\.mikka\/npm'/)
  for (const command of calls.slice(1)) assert.match(command, /export PATH=.*node@22\/bin/)
  assert.equal(calls.some(command => command.includes('mikka daemon status')), false)
  assert.equal(statusReads, 1)
})

test('check failure is structured, writes a private full log, and never starts npm', async t => {
  const home = await mkdtemp(join(tmpdir(), 'mikka-check-'))
  const calls: string[] = []
  const installer = new LocalInstaller(ownerId => ({ ownerId, serverUrl: OFFICIAL_SERVER, dataDir: '/tmp/test-profile' }), async () => { throw new Error('must not mint') }, async () => false, 'prod', async (_command, args) => {
    calls.push(args.at(-1)!)
    throw new InstallProcessError('Node.js >=22 required', 'v18.20.8\n', 'Node.js >=22 required\n', 1)
  }, home)
  try {
    await installer.start('owner', 'install')
    await t.waitFor(() => assert.equal(installer.state()?.status, 'failed'))
    const failure = installer.state()!
    assert.equal(failure.step, 'check')
    assert.equal(failure.error?.cause, 'node_required')
    assert.equal(failure.error?.remedy, 'install_node_22')
    assert.match(failure.reason ?? '', /^Node\.js >=22 required/)
    assert.equal(calls.some(command => command.includes('npm install')), false)
    assert.ok(failure.error?.logPath)
    assert.match(await readFile(failure.error.logPath, 'utf8'), /v18\.20\.8/)
    assert.equal((await stat(failure.error.logPath)).mode & 0o777, 0o600)
    assert.ok(failure.reason?.includes('v18.20.8'), 'older desktops can expand the complete redacted diagnostic through reason')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('stdin registration credentials are redacted even when a failed child echoes them', async () => {
  const token = 'synthetic-private-registration-token'
  await assert.rejects(runProcess(process.execPath, ['-e', "process.stdin.on('data',s=>{process.stdout.write(s);process.stderr.write(s)});process.stdin.on('end',()=>process.exit(1))"], `${token}\n`), error => {
    assert.ok(error instanceof InstallProcessError)
    assert.equal(`${error.message}${error.stdout}${error.stderr}`.includes(token), false)
    return true
  })
})

test('discovery includes nvm, fnm, Volta and Homebrew instead of relying on interactive shell setup', () => {
  const script = nodeDiscoveryScript(22, '/home/test')
  for (const path of ['.nvm/versions/node/', '.local/share/fnm/node-versions/', '.volta/tools/image/node/', '/opt/homebrew/opt/node@']) assert.ok(script.includes(path))
  assert.ok(script.includes('>= 22'))
})
