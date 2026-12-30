import { parseArgs } from 'node:util'
import { daemonRpc, type DeviceForemanBinding } from '@mikka/protocol'
import type { CliIO } from './cli'
import { canonicalDeviceServer } from './device-server'
import { DAEMON_VERSION, defaultDataDir } from './paths'
import { connectDaemonInDataDir, isNoDaemon } from './rpc/client'

export { disconnectDeviceProfile } from './disconnect-profile'

export const LOCAL_USAGE = `  mikka local start [--model <id>] [--model-url http://127.0.0.1:11434/v1] [--dev] [--data-dir <dir>] [--json]
  mikka local status [--dev] [--data-dir <dir>] [--json]
  mikka local stop [--dev] [--data-dir <dir>] [--json]`

const errors: Record<string, string> = {
  localDaemonRequired: 'Start the daemon for your selected server.',
  localSignInRequired: 'Sign in and connect this device to your selected server.',
  localDeviceMismatch: 'The active daemon belongs to another server, account or device.',
  localResourcesMissing: 'Install the Mikka daemon package with Eve resources.',
  localModelRequired: 'Provide --model on first start.',
  localModelSettingsInvalid: 'Use a model ID and a loopback HTTP /v1 address with a port above 1023.',
  localModelUnavailable: 'Start the local OpenAI-compatible model server and check --model-url.',
  localModelNotListed: 'The local model server did not list that model.',
  localServiceUnavailable: 'Check the device connection to your server and retry.',
}

export type LocalCliProfile = DeviceForemanBinding & { dataDir: string }

/** The CLI is only a client of the already authenticated daemon. Desktop
 * supplies the signed-in identity, never a credential or executable path. */
export async function runLocalCli(
  argv: string[], io: CliIO = { out: line => console.log(line), err: line => console.error(line) },
  profile?: LocalCliProfile,
): Promise<number> {
  let options
  try {
    options = parseArgs({ args: argv, allowPositionals: true, options: {
      model: { type: 'string' }, 'model-url': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      dev: { type: 'boolean' }, 'data-dir': { type: 'string' },
    } })
  } catch {
    io.err(LOCAL_USAGE)
    return 2
  }
  const { positionals, values } = options
  const [action] = positionals
  if (values.help) { io.out(LOCAL_USAGE); return 0 }
  if (positionals.length !== 1 || (action !== 'start' && action !== 'status' && action !== 'stop') ||
    (profile && (values.dev || values['data-dir'] !== undefined)) ||
    (action !== 'start' && (values.model !== undefined || values['model-url'] !== undefined))) {
    io.err(LOCAL_USAGE)
    return 2
  }
  const fail = (error: string) => {
    if (values.json) io.out(JSON.stringify({ state: 'unavailable', serverUrl: null, deviceId: null, ownerId: null, model: null, error }))
    else io.err(errors[error] ?? errors.localServiceUnavailable!)
    return 1
  }
  try {
    const dataDir = profile?.dataDir ?? values['data-dir'] ?? defaultDataDir(values.dev ? 'dev' : 'prod')
    const expected = profile ? { serverUrl: canonicalDeviceServer(profile.serverUrl), ownerId: profile.ownerId, deviceId: profile.deviceId } : undefined
    const params = daemonRpc['device.foreman'].params.safeParse({ action, expected, model: values.model, modelUrl: values['model-url'] })
    if (!params.success) return fail('localModelSettingsInvalid')
    const client = await connectDaemonInDataDir(dataDir, { name: 'mikka-cli', version: DAEMON_VERSION })
    try {
      const result = await client.request('device.foreman', params.data)
      if (expected && (result.serverUrl !== expected.serverUrl || result.ownerId !== expected.ownerId || result.deviceId !== expected.deviceId))
        return fail('localDeviceMismatch')
      if (values.json) io.out(JSON.stringify(result))
      else if (result.error) io.err(errors[result.error] ?? errors.localServiceUnavailable!)
      else io.out(`Mikka local ${result.state}  ${result.serverUrl}${result.model ? '  ' + result.model : ''}`)
      return result.state === 'unavailable' ? 1 : 0
    } finally { client.close() }
  } catch (error) {
    if (isNoDaemon(error)) return fail('localDaemonRequired')
    return fail(error instanceof Error && Object.hasOwn(errors, error.message) ? error.message : 'localServiceUnavailable')
  }
}
