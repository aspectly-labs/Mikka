import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCAL_TARGET } from '@mikka/protocol/bridge'
import { OFFLINE_DEVICE } from './daemon-map'
import { localSetupController } from './local-setup'
import { LocalInstaller, loginShell, runProcess } from './ssh-install'

const unregistered = {
  localDevice: async () => ({ ...OFFLINE_DEVICE, status: 'online' as const, server: 'unregistered' as const }),
  localOwner: async () => ({ ownerId: 'owner' }),
  localAccount: async () => ({ ownerId: 'owner', deviceIds: ['this-mac'] }),
}

test('local failures identify the exact step and stop setup', async t => {
  const home = await mkdtemp(join(tmpdir(), 'mikka-install-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const commandsByStep = { check: '/bin/sh -c', install: 'npm install', service: 'mikka daemon service install', connect: 'mikka daemon login' }
  for (const [step, command] of Object.entries(commandsByStep)) {
    const commands: string[] = []
    const installer = new LocalInstaller(ownerId => ({ ownerId, serverUrl: 'https://example.com/mikka', dataDir: '/tmp/test-profile' }), async () => 'synthetic-grant', async () => true, 'prod', async (_command, args) => {
      commands.push(args[1])
      if (args[1].startsWith(command)) throw new Error(`${step} rejected`)
      return ''
    }, home)
    await installer.start('owner', 'install')
    await t.waitFor(() => assert.equal(installer.state()?.status, 'failed'))
    assert.equal(installer.state()?.step, step)
    assert.equal(installer.state()?.retryable, true)
    assert.ok(commands.at(-1)?.startsWith(command))
  }
})

test('process runner returns output and maps failures and timeouts', async () => {
  assert.equal(await runProcess(process.execPath, ['-e', 'console.log("ready")']), 'ready')
  await assert.rejects(runProcess(process.execPath, ['-e', 'console.error("permission denied");process.exit(1)']), /permission denied/)
  await assert.rejects(runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], undefined, 50), /timed out/)
})

test('cancelled and timed out commands stop their own installer descendants', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  for (const mode of ['cancel', 'timeout']) {
    const directory = await mkdtemp(join(tmpdir(), 'mikka-installer-process-'))
    const pidFile = join(directory, 'child.pid')
    const beatFile = join(directory, 'heartbeat')
    const controller = new AbortController()
    let pid: number | undefined
    let failure: unknown
    try {
      // Start the real descendant directly from sh. Booting two Node runtimes
      // can exhaust the fixture timeout before cancellation is even exercised.
      const script = `
        (i=0; while :; do i=$((i + 1)); printf '%s' "$i" > "$2.tmp"; mv "$2.tmp" "$2"; sleep 0.02; done) &
        echo "$!" > "$1"
        wait
      `
      const running = runProcess('/bin/sh', ['-c', script, 'fixture', pidFile, beatFile], undefined, mode === 'timeout' ? 1500 : 5000, controller.signal)
      // Attach before waiting for the child, so an actual early failure is not
      // an unhandled rejection. The assertion below still observes the result.
      running.catch(() => {})
      const deadline = Date.now() + 1000
      let heartbeat: string | undefined
      while (!heartbeat && Date.now() < deadline) {
        try { pid = Number(await readFile(pidFile, 'utf8')); heartbeat = await readFile(beatFile, 'utf8') } catch { /* Child has not started yet. */ }
        if (!heartbeat) await new Promise(done => setTimeout(done, 20))
      }
      assert.ok(heartbeat && Number.isSafeInteger(pid) && pid! > 1, 'The real descendant must be running before cancellation')
      if (mode === 'cancel') controller.abort()
      await assert.rejects(running, { message: mode === 'cancel' ? 'cancelled' : 'Installation timed out' })
      const stopped = await readFile(beatFile, 'utf8')
      await new Promise(done => setTimeout(done, 120))
      assert.equal(await readFile(beatFile, 'utf8'), stopped, 'A completed cancellation must leave no installer descendant writing')
    } catch (error) { failure = error
    } finally {
      controller.abort()
      // Only the exact test-owned descendant is eligible for fallback cleanup
      // if the regression reappears; no scan or broad process matching.
      if (pid) { try { process.kill(pid, 'SIGKILL') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure = new AggregateError([...(failure ? [failure] : []), error], 'Fixture process cleanup failed')
      } }
      await rm(directory, { recursive: true, force: true })
    }
    if (failure) throw failure
  }
})

test('cancel kills the in-flight process, preserves the step, and retry completes', async t => {
  let serviceStarted = false
  let installStarted!: () => void
  const installing = new Promise<void>(resolve => { installStarted = resolve })
  let mintCount = 0
  let block = true
  let killed = false
  const installer = new LocalInstaller(ownerId => ({ ownerId, serverUrl: 'https://example.com/mikka', dataDir: '/tmp/test-profile' }), async () => { mintCount++; return 'synthetic-grant' }, async id => id === 'this-mac', 'prod', async (_command, args, input, timeout, signal) => {
    if (args[1].startsWith('mikka daemon service install')) serviceStarted = true
    if (args.at(-1)?.startsWith('npm install') && block) {
      installStarted()
      try {
        await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], input, timeout, signal)
      } catch (error) { killed = signal?.aborted === true; throw error }
    }
    if (args.at(-1)?.startsWith('mikka daemon status ')) return '{"server":"online","deviceId":"this-mac"}'
    return ''
  })
  const setup = localSetupController(installer, unregistered)
  await setup()
  await installing
  const id = installer.state()!.id
  assert.equal((await setup())?.id, id)
  await assert.rejects(installer.cancel('foreign-id'), /No active installation/)
  const cancelled = await installer.cancel(id)
  assert.equal(killed, true)
  assert.equal(cancelled?.reason, 'cancelled')
  assert.equal(cancelled?.retryable, true)
  assert.equal(cancelled?.status, 'failed')
  assert.equal(cancelled?.step, 'install')
  assert.equal(mintCount, 0)
  assert.equal(serviceStarted, false)
  block = false
  assert.notEqual((await setup())?.id, id)
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
  assert.equal(mintCount, 1)
  assert.equal(serviceStarted, true)
})

function localInstaller(
  flavor: 'prod' | 'dev',
  execute?: (script: string) => string | void,
  verify: (id: string, ownerId: string) => Promise<boolean> = async () => true,
) {
  const calls: { command: string; args: string[]; input?: string }[] = []
  let minted = 0
  const installer = new LocalInstaller(ownerId => ({ ownerId, serverUrl: 'https://example.com/mikka', dataDir: '/tmp/test-profile' }), async () => { minted++; return 'private-token' }, verify, flavor, async (command, args, input) => {
    calls.push({ command, args, input })
    const script = args[1]
    return execute?.(script) ?? (script.startsWith('mikka daemon status') ? '{"server":"online","deviceId":"this-mac"}' : '')
  }, '/home/nobody', { command: '/bin/zsh', args: script => ['-lc', script] })
  return { installer, calls, minted: () => minted }
}

test('添加这台电脑 installs, starts and signs in the daemon here as a laptop, with no SSH', async context => {
  const t = localInstaller('prod')
  const first = await t.installer.start('owner', 'install')
  assert.equal(first?.target, LOCAL_TARGET)
  await context.waitFor(() => assert.equal(t.installer.state()?.status, 'online'))
  assert.equal(t.installer.state()?.deviceId, 'this-mac')
  assert.ok(t.calls.every(call => call.command === '/bin/zsh' && call.args[0] === '-lc'), 'every step runs in the login shell')
  assert.equal(t.calls.some(call => ['ssh', 'ssh-keygen', 'ssh-keyscan'].includes(call.command)), false)
  const scripts = t.calls.map(call => call.args[1])
  assert.ok(scripts.some(script => script.startsWith('npm install --global --cache ') && script.includes('--prefix ')))
  assert.ok(scripts.includes("mikka daemon service install --server 'https://example.com/mikka' --device-type laptop --owner-id 'owner' --data-dir '/tmp/test-profile'"))
  assert.equal(t.minted(), 1)
  assert.equal(t.calls.filter(call => call.input === 'private-token\n').length, 1)
  assert.equal(JSON.stringify(t.calls.map(call => call.args)).includes('private-token'), false)
  assert.equal(JSON.stringify(t.installer.state()).includes('private-token'), false)
})

test('a dev desktop adds its own dev daemon', async context => {
  const t = localInstaller('dev')
  await t.installer.start('owner', 'install')
  await context.waitFor(() => assert.equal(t.installer.state()?.status, 'online'))
  const scripts = t.calls.map(call => call.args[1])
  assert.ok(scripts.includes("mikka daemon service install --server 'https://example.com/mikka' --device-type laptop --owner-id 'owner' --data-dir '/tmp/test-profile' --dev"))
  assert.ok(scripts.includes("mikka daemon login --server 'https://example.com/mikka' --registration-token-stdin --owner-id 'owner' --data-dir '/tmp/test-profile' --dev"))
  assert.ok(scripts.includes("mikka daemon status --server 'https://example.com/mikka' --owner-id 'owner' --data-dir '/tmp/test-profile' --dev"))
})

test('repair restarts a configured daemon without installing or signing in again', async context => {
  const t = localInstaller('prod')
  const [first, duplicate] = await Promise.all([t.installer.start('owner', 'repair'), t.installer.start('owner', 'install')])
  assert.equal(duplicate?.id, first?.id)
  assert.equal(first?.step, 'service')
  await context.waitFor(() => assert.equal(t.installer.state()?.status, 'online'))
  const scripts = t.calls.map(call => call.args[1])
  assert.deepEqual(scripts.slice(1), ["mikka daemon service install --server 'https://example.com/mikka' --device-type laptop --owner-id 'owner' --data-dir '/tmp/test-profile'", "mikka daemon status --server 'https://example.com/mikka' --owner-id 'owner' --data-dir '/tmp/test-profile'"])
  assert.equal(t.minted(), 0)
})

test('the login shell is $SHELL when it is a plain path, else the platform default', () => {
  assert.equal(loginShell({ SHELL: '/opt/homebrew/bin/fish' }, 'darwin').command, '/opt/homebrew/bin/fish')
  assert.equal(loginShell({}, 'darwin').command, '/bin/zsh')
  assert.equal(loginShell({ SHELL: '/bin/bash; rm -rf ~' }, 'linux').command, '/bin/sh')
  assert.deepEqual(loginShell({}, 'linux').args('mikka daemon status'), ['-lc', 'mikka daemon status'])
})

test('automatic repair never reports another account\'s recovered daemon as this person\'s device', async context => {
  let deviceId = 'device-a'
  const t = localInstaller('prod', script => {
    if (script.startsWith('mikka daemon login')) deviceId = 'device-b'
    if (script.startsWith('mikka daemon status')) return JSON.stringify({ server: 'online', deviceId })
  }, async id => id === 'device-b')
  await t.installer.start('owner', 'repair')
  await context.waitFor(() => assert.equal(t.installer.state()?.status, 'online'))
  assert.equal(t.installer.state()?.deviceId, 'device-b')
  assert.equal(t.minted(), 1)
})

test('an unconfirmed account fails repair without registering again or reporting online', async context => {
  const t = localInstaller('prod', undefined, async () => { throw new Error('session changed or unavailable') })
  await t.installer.start('owner-a', 'repair')
  await context.waitFor(() => assert.equal(t.installer.state()?.status, 'failed'))
  assert.equal(t.installer.state()?.error?.cause, 'connection_failed')
  assert.equal(t.minted(), 0)
})

test('automatic repair installs and signs in when the restart fails (first launch)', async context => {
  let restartFailed = false
  const t = localInstaller('prod', script => {
    if (script.startsWith('mikka daemon service install') && !restartFailed) {
      restartFailed = true
      throw new Error('zsh: command not found: mikka')
    }
  })
  await t.installer.start('owner', 'repair')
  await context.waitFor(() => assert.equal(t.installer.state()?.status, 'online'))
  const scripts = t.calls.map(call => call.args[1])
  assert.ok(scripts.some(script => script.startsWith('npm install --global --cache ') && script.includes('--prefix ')))
  assert.ok(scripts.some(script => script.startsWith('mikka daemon login')))
})

test('a failed automatic install keeps the reason and retry installs again', async t => {
  let attempt = 0
  const { installer } = localInstaller('prod', script => {
    if (script.startsWith('npm install --global --cache ') && attempt++ === 0) throw new Error('npm ERR! code EACCES')
  })
  const setup = localSetupController(installer, unregistered)
  await setup()
  await t.waitFor(() => assert.equal(installer.state()?.status, 'failed'))
  const failed = installer.state()!
  assert.equal(failed.step, 'install')
  assert.equal(failed.error?.cause, 'npm_permission')
  assert.match(failed.reason ?? '', /^Cannot write the Mikka install directory/)
  assert.notEqual((await setup())?.id, failed.id)
  await t.waitFor(() => assert.equal(installer.state()?.status, 'online'))
})
test('switching the issuing server mid-enrollment cannot send a pending grant to either daemon', async t => {
  const profile = { ownerId: 'alice', serverUrl: 'https://self.example/mikka', dataDir: '/tmp/acct', resources: '/app/mikka-local' }
  let current: typeof profile | null = profile
  let release!: (grant: string) => void
  const scripts: string[] = []
  const installer = new LocalInstaller(() => current, () => new Promise(resolve => { release = resolve }), async () => true, 'prod', async (_command, args) => {
    scripts.push(args[1])
    return ''
  })
  await installer.start('alice', 'install')
  await t.waitFor(() => assert.ok(release))
  assert.ok(scripts.some(script => script.includes("--server 'https://self.example/mikka' --device-type laptop --owner-id 'alice' --data-dir '/tmp/acct' --local-resources '/app/mikka-local'")))
  current = { ...profile, serverUrl: 'https://cloud.test/mikka' }
  const cancellation = installer.scopeChanged()
  release('test-grant')
  await cancellation
  await installer.start('alice', 'none')
  assert.equal(installer.state(), null)
  assert.equal(scripts.some(script => script.includes('daemon login')), false)
  current = null
  await assert.rejects(installer.start('alice', 'install'), /Sign in/)
})
