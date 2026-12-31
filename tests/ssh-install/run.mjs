import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const fixture = mkdtempSync(join(tmpdir(), 'mikka-491-run-'))
const container = 'mikka-491-ci-ssh'
const run = (program, args, options = {}) => execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options })
try {
  // This suite exercises managed updates. Its fake hosted service and npm
  // registry live entirely in the SSH fixture. Never retarget a real build.
  const daemon = join(fixture, 'packages/daemon')
  cpSync('LICENSE', join(fixture, 'LICENSE'))
  cpSync('packages/daemon', daemon, {
    recursive: true,
    filter: path => !/(?:^|\/)(?:node_modules|dist|\.retained-build-[^/]+)$/.test(path),
  })
  symlinkSync(resolve('packages/daemon/node_modules'), join(daemon, 'node_modules'), 'dir')
  const issuer = join(daemon, 'src/device-server.ts')
  const source = readFileSync(issuer, 'utf8')
  const local = source.replace("export const CLOUD_SERVER = 'https://app.aspectlylabs.com/mikka'",
    "export const CLOUD_SERVER = 'http://127.0.0.1:34991/mikka'")
  if (local === source) throw new Error('The SSH test needs its isolated hosted issuer')
  writeFileSync(issuer, local)
  const manifestPath = join(daemon, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const tarballs = {}
  for (const version of ['1.0.0', '1.0.1']) {
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version }))
    const build = run(process.execPath, [join(daemon, 'scripts/build.mjs')])
    const directory = /Retained build directory: (.+)/.exec(build)?.[1]
    if (!directory) throw new Error('Missing daemon build artifact')
    const packed = JSON.parse(run('npm', ['pack', directory, '--json', '--pack-destination', fixture]))[0]
    tarballs[version] = join(fixture, packed.filename)
  }
  run('docker', ['build', '-t', 'mikka-491-ssh-test', 'tests/ssh-install'], { stdio: 'inherit' })
  run('docker', ['run', '-d', '--rm', '--privileged', '--name', container, '--tmpfs', '/run', '--tmpfs', '/run/lock', '-p', '127.0.0.1:22491:22', 'mikka-491-ssh-test'])
  // systemd starts sshd asynchronously; wait for its actual readiness.
  run('docker', ['exec', container, 'sh', '-c', 'for i in $(seq 1 30); do systemctl is-active --quiet ssh && exit 0; sleep 1; done; exit 1'])
  run('docker', ['cp', tarballs['1.0.0'], `${container}:/tmp/mikka.tgz`])
  run('docker', ['exec', container, 'sh', '-c', 'printf "%s\\n" "@aspectlylabs:registry=http://127.0.0.1:34991/registry/" "fetch-retries=0" "prefer-online=true" > /root/.npmrc'])
  if (process.env.MIKKA_SSH_TEST_NPM_CACHE) {
    run('docker', ['exec', container, 'mkdir', '-p', '/tmp/cache'])
    run('docker', ['cp', join(process.env.MIKKA_SSH_TEST_NPM_CACHE, '_cacache'), `${container}:/tmp/cache/_cacache`])
  }
  run(process.execPath, ['--import', 'tsx', '--test', 'tests/ssh-install/e2e.test.ts'], {
    env: { ...process.env, MIKKA_SSH_TEST_CONTAINER: container, MIKKA_SSH_TEST_TARBALLS: JSON.stringify(tarballs) }, stdio: 'inherit',
  })
} finally {
  try { run('docker', ['stop', container]) } catch { /* fixture may not have started */ }
  rmSync(fixture, { recursive: true, force: true })
}
