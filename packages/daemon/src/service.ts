import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runServiceNpm } from './auto-update'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const exec = promisify(execFile)
const label = 'com.aspectlylabs.mikka.daemon'
const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const unitQuote = (s: string) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', () => '$$')}"`
type ServiceOptions = { dataDir?: string; dev?: boolean; autoUpdate?: boolean; ownerId?: string; localResources?: string }
export function serviceDefinition(input: ServiceOptions & { platform: string; node: string; entry: string; server: string; home: string; path: string; deviceType: string }) {
  const args = [input.node, input.entry, 'daemon', '--server', input.server]
  if (input.dataDir) args.push('--data-dir', resolve(input.dataDir))
  if (input.ownerId) args.push('--owner-id', input.ownerId)
  if (input.localResources) args.push('--local-resources', resolve(input.localResources))
  if (input.dev) args.push('--dev')
  if (input.autoUpdate === false) args.push('--no-auto-update')
  if (input.platform === 'linux') return `[Unit]\nDescription=Mikka daemon\nAfter=network-online.target\n\n[Service]\nExecStart=${args.map(unitQuote).join(' ')}\nRestart=on-failure\nRestartSec=5\nEnvironment=${unitQuote(`PATH=${input.path}`)}\nEnvironment=MIKKA_SERVICE=systemd\nEnvironment=MIKKA_DEVICE_TYPE=${input.deviceType === 'server' ? 'server' : 'laptop'}\n\n[Install]\nWantedBy=default.target\n`
  if (input.platform !== 'darwin') throw new Error('Services require Linux or macOS')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(input.path)}</string><key>MIKKA_SERVICE</key><string>launchd</string><key>MIKKA_DEVICE_TYPE</key><string>${input.deviceType === 'server' ? 'server' : 'laptop'}</string></dict><key>StandardErrorPath</key><string>${xml(join(input.home, 'Library/Logs/mikka-daemon.log'))}</string></dict></plist>\n`
}
export async function installService(server: string, deviceType = 'server', options: ServiceOptions = {}) {
  const url = new URL(server)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid server URL')
  const home = homedir()
  const content = serviceDefinition({ platform: process.platform, node: process.execPath, entry: resolve(process.argv[1]), server, home, path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', deviceType, ...options })
  if (process.platform === 'linux') {
    const file = join(home, '.config/systemd/user/mikka-daemon.service')
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, content, { mode: 0o600 })
    // Permission varies by host. A denied linger request does not prevent the user service.
    await exec('loginctl', ['enable-linger'], { timeout: 10_000 }).catch(() => undefined)
    await exec('systemctl', ['--user', 'daemon-reload'])
    await exec('systemctl', ['--user', 'enable', 'mikka-daemon.service'])
    await exec('systemctl', ['--user', 'restart', 'mikka-daemon.service'])
  } else {
    const file = join(home, 'Library/LaunchAgents', `${label}.plist`)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await mkdir(join(home, 'Library/Logs'), { recursive: true })
    const domain = `gui/${process.getuid!()}`
    await installLaunchAgent(domain, file, content)
  }
}

export async function installLaunchAgent(domain: string, file: string, content: string, run: (program: string, args: string[]) => Promise<unknown> = exec) {
  const target = `${domain}/${label}`
  const previous = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  const registered = await run('launchctl', ['print', target]).then(() => true, (error: unknown) => {
    // launchctl print returns 113 for a service missing from this domain.
    if (error instanceof Error && 'code' in error && error.code === 113) return false
    throw error
  })
  if (registered && previous === content) {
    // Reuse the existing registration: bootout is asynchronous on macOS.
    await run('launchctl', ['kickstart', '-k', target])
    return
  }
  if (registered) await run('launchctl', ['bootout', target])
  if (previous !== content) await writeFile(file, content, { mode: 0o600 })
  try {
    await run('launchctl', ['bootstrap', domain, file])
  } catch (error) {
    // An old registration can still be draining. A retry must not mistake
    // the unaccepted new arguments on disk for the currently loaded ones.
    if (previous !== content) {
      if (previous === undefined) await rm(file, { force: true })
      else await writeFile(file, previous, { mode: 0o600 })
    }
    throw error
  }
}

/** Let the service manager launch the replacement, preserving the same account/config. */
export async function restartService(update: boolean, beforeRestart: () => void, dependencies = {
  manager: process.env.MIKKA_SERVICE,
  update: async () => { await runServiceNpm(['install', '--global', '--engine-strict', '@aspectlylabs/mikka']) },
  restart: () => { setImmediate(() => { if (canRestart()) process.kill(process.pid, 'SIGUSR2') }) },
}, canRestart = () => true) {
  const manager = dependencies.manager
  if (manager !== 'systemd' && manager !== 'launchd') throw new Error('Daemon is not running as a managed service')
  if (update) await dependencies.update()
  // A failed exit triggers Restart=on-failure / KeepAlive.SuccessfulExit=false.
  // SIGUSR2 runs normal drain/cleanup first, then exits with failure for the manager.
  if (!canRestart()) return
  beforeRestart()
  dependencies.restart()
}

/** Remove only our service definition; npm, repositories and worktrees stay. */
export async function uninstallService(clearCredential: () => void, dependencies = {
  manager: process.env.MIKKA_SERVICE,
  home: homedir(),
  uid: process.getuid?.() ?? 0,
  run: async (program: string, args: string[]) => { await exec(program, args, { timeout: 10_000 }) },
  exit: (): void => { process.exit(0) },
}) {
  try {
    if (dependencies.manager === 'systemd') {
      await dependencies.run('systemctl', ['--user', 'disable', 'mikka-daemon.service'])
      await rm(join(dependencies.home, '.config/systemd/user/mikka-daemon.service'), { force: true })
      await dependencies.run('systemctl', ['--user', 'daemon-reload'])
    } else if (dependencies.manager === 'launchd') {
      await rm(join(dependencies.home, 'Library/LaunchAgents', `${label}.plist`), { force: true })
    }
  } finally {
    // bootout can terminate this process, so forget credentials first.
    clearCredential()
    try {
      if (dependencies.manager === 'launchd') await dependencies.run('launchctl', ['bootout', `gui/${dependencies.uid}/${label}`])
    } finally { dependencies.exit() }
  }
}
