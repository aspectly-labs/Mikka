import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { HOSTED_API_HEADERS, type Flavor } from '@mikka/protocol'
import type { CliIO } from './cli'
import { loadDeviceFile } from './device-file'
import { canonicalDeviceServer, CLOUD_SERVER } from './device-server'
import { readJson } from './fs-util'
import { accountDataDir, daemonPaths } from './paths'

const SERVER_URLS: Record<Flavor, string> = {
  prod: CLOUD_SERVER,
  dev: 'http://localhost:4000',
}

const INTEROP_TOKEN_RE = /^(?:mkp_|mksvc_)[A-Za-z0-9_-]+$/i
const MAX_CLI_AUTH_BYTES = 64 * 1024

export interface ThreadCliDeps {
  fetch?: typeof fetch
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  readStdin?: () => Promise<string>
  promptSecret?: (prompt: string) => Promise<string>
}

export interface ResolvedCliConnection {
  serverUrl: string
  token: string
}

export interface CliConnectionFlags {
  dev?: boolean
  server?: string
  token?: string
  'data-dir'?: string
}

const cliAuthFileSchema = z.object({
  serverUrl: z.string(),
  token: z.string(),
  principalKind: z.enum(['account', 'service']),
  workspaceId: z.string(),
  userId: z.string().optional(),
  serviceIdentityId: z.string().optional(),
  email: z.string().optional(),
  scopes: z.array(z.string()).optional(),
})

type SavedCliAuth = z.infer<typeof cliAuthFileSchema>

type CliAuthRead =
  | { state: 'missing' }
  | { state: 'invalid' }
  | { state: 'valid'; serverUrl: string; auth: SavedCliAuth }

type DeviceProfileRead =
  | { state: 'missing' }
  | { state: 'missing_server' }
  | { state: 'invalid_server' }
  | { state: 'valid'; serverUrl: string }

export function isValidInteropToken(token: string): boolean {
  return !/[\r\n\0]/.test(token) && INTEROP_TOKEN_RE.test(token)
}

function readSavedDeviceServer(dataDir: string): DeviceProfileRead {
  const file = daemonPaths(dataDir).device
  if (!existsSync(file)) return { state: 'missing' }
  const raw = readJson(file)
  if (!raw) return { state: 'missing_server' }
  const loaded = loadDeviceFile(raw)
  if (!loaded.serverUrl) return { state: 'missing_server' }
  try {
    return { state: 'valid', serverUrl: canonicalDeviceServer(loaded.serverUrl) }
  } catch {
    return { state: 'invalid_server' }
  }
}

/** Reject symlinks, FIFOs, directories, and oversized files before opening or parsing `cli-auth.json`. */
function readRegularJsonFile(file: string): { exists: false } | { exists: true; value: unknown } {
  let stat
  try {
    stat = lstatSync(file)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { exists: false }
    return { exists: true, value: undefined }
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CLI_AUTH_BYTES) {
    return { exists: true, value: undefined }
  }
  let fd: number
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return { exists: true, value: undefined }
  }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > MAX_CLI_AUTH_BYTES) return { exists: true, value: undefined }
    return { exists: true, value: JSON.parse(readFileSync(fd, 'utf8')) }
  } catch {
    return { exists: true, value: undefined }
  } finally {
    closeSync(fd)
  }
}

function readSavedCliAuth(dataDir: string): CliAuthRead {
  const result = readRegularJsonFile(daemonPaths(dataDir).cliAuth)
  if (!result.exists) return { state: 'missing' }
  const parsed = cliAuthFileSchema.safeParse(result.value)
  if (!parsed.success || !isValidInteropToken(parsed.data.token)) return { state: 'invalid' }
  try {
    return { state: 'valid', serverUrl: canonicalDeviceServer(parsed.data.serverUrl), auth: parsed.data }
  } catch {
    return { state: 'invalid' }
  }
}

export function resolveServerTarget(
  values: CliConnectionFlags,
  env: NodeJS.ProcessEnv,
  allowCorruptAuthFile: boolean,
):
  | { ok: true; serverUrl: string; dataDir: string; explicitServer?: string; savedAuth: CliAuthRead }
  | { ok: false; error: string; exitCode: number } {
  const flavor: Flavor = values.dev ? 'dev' : 'prod'
  const rawExplicitServer = values.server ?? env.MIKKA_PUBLIC_URL

  let explicitServer: string | undefined
  if (rawExplicitServer !== undefined) {
    try {
      explicitServer = canonicalDeviceServer(rawExplicitServer)
    } catch {
      return { ok: false, error: 'Expected an HTTPS or loopback server URL.', exitCode: 2 }
    }
  }

  let explicitDataDir: string | undefined
  if (values['data-dir'] !== undefined) {
    const trimmed = values['data-dir'].trim()
    if (!trimmed || trimmed.includes('\0')) {
      return { ok: false, error: 'Expected a valid non-empty directory path for --data-dir.', exitCode: 2 }
    }
    explicitDataDir = resolve(trimmed)
  }

  let deviceServerUrl: string | undefined
  let explicitDirAuth: CliAuthRead = { state: 'missing' }
  if (explicitDataDir) {
    const device = readSavedDeviceServer(explicitDataDir)
    if (device.state === 'missing_server') {
      return {
        ok: false,
        error: 'The selected --data-dir profile is missing its serverUrl; refusing to guess target server.',
        exitCode: 1,
      }
    }
    if (device.state === 'invalid_server') {
      return { ok: false, error: 'Saved device profile contains an invalid server URL.', exitCode: 1 }
    }
    if (device.state === 'valid') deviceServerUrl = device.serverUrl

    if (explicitServer && deviceServerUrl && explicitServer !== deviceServerUrl) {
      return {
        ok: false,
        error: 'The selected --data-dir belongs to a different server. Pass a matching --server or omit --data-dir.',
        exitCode: 1,
      }
    }

    explicitDirAuth = readSavedCliAuth(explicitDataDir)
    if (explicitDirAuth.state === 'invalid' && !allowCorruptAuthFile) {
      return { ok: false, error: 'Saved CLI credentials file is invalid. Run `mikka login` to re-authenticate.', exitCode: 1 }
    }
    if (explicitDirAuth.state === 'valid') {
      if (deviceServerUrl && explicitDirAuth.serverUrl !== deviceServerUrl) {
        return { ok: false, error: 'Saved CLI credentials do not match the server configured in this --data-dir.', exitCode: 1 }
      }
      if (explicitServer && explicitDirAuth.serverUrl !== explicitServer) {
        return {
          ok: false,
          error: 'Saved CLI credentials belong to a different server. Pass a matching --server or use a separate --data-dir.',
          exitCode: 1,
        }
      }
    }
  }

  const savedAuthServer = explicitDirAuth.state === 'valid' ? explicitDirAuth.serverUrl : undefined
  const serverUrl = explicitServer ?? deviceServerUrl ?? savedAuthServer ?? SERVER_URLS[flavor]
  const dataDir = explicitDataDir ?? resolve(accountDataDir(flavor, serverUrl, null, env))
  const savedAuth = explicitDataDir ? explicitDirAuth : readSavedCliAuth(dataDir)
  return { ok: true, serverUrl, dataDir, explicitServer, savedAuth }
}

function validateExplicitToken(
  raw: string,
  emptyError: string,
): { ok: true; token: string } | { ok: false; error: string; exitCode: number } {
  const token = raw.trim()
  if (!token) return { ok: false, error: emptyError, exitCode: 2 }
  if (!isValidInteropToken(token)) {
    return {
      ok: false,
      error: 'Invalid API token for `/api/v1/threads`. Expected a Personal Access Token (`mkp_...`) or service key (`mksvc_...`), not a daemon device credential.',
      exitCode: 1,
    }
  }
  return { ok: true, token }
}

/**
 * Resolves the target Mikka server and `/api/v1` bearer token (`mkp_` PAT or `mksvc_` service key).
 * Precedence: explicit `--token` -> `MIKKA_API_TOKEN` -> saved `cli-auth.json` for that exact server.
 * Explicit empty `--token` or `MIKKA_API_TOKEN` fails closed instead of falling back to saved credentials.
 */
export function resolveThreadCliConnection(
  values: CliConnectionFlags,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; connection: ResolvedCliConnection } | { ok: false; error: string; exitCode: number } {
  const target = resolveServerTarget(values, env, false)
  if (!target.ok) return target

  if (values.token !== undefined) {
    const checked = validateExplicitToken(values.token, 'Expected a non-empty API token for --token.')
    if (!checked.ok) return checked
    return { ok: true, connection: { serverUrl: target.serverUrl, token: checked.token } }
  }

  if (env.MIKKA_API_TOKEN !== undefined) {
    const checked = validateExplicitToken(
      env.MIKKA_API_TOKEN,
      'MIKKA_API_TOKEN is set but empty; refusing to fall back to saved credentials.',
    )
    if (!checked.ok) return checked
    return { ok: true, connection: { serverUrl: target.serverUrl, token: checked.token } }
  }

  if (target.savedAuth.state === 'invalid') {
    return { ok: false, error: 'Saved CLI credentials file is invalid. Run `mikka login` to re-authenticate.', exitCode: 1 }
  }
  if (target.savedAuth.state === 'valid') {
    if (target.savedAuth.serverUrl !== target.serverUrl) {
      return {
        ok: false,
        error: 'Saved CLI credentials belong to a different server; refusing to send token across servers.',
        exitCode: 1,
      }
    }
    return { ok: true, connection: { serverUrl: target.serverUrl, token: target.savedAuth.auth.token } }
  }

  return {
    ok: false,
    error: 'Authentication required. Run `mikka login`, or pass a Personal Access Token (`mkp_...`) or service key (`mksvc_...`) via --token or MIKKA_API_TOKEN.',
    exitCode: 1,
  }
}

export function apiHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...HOSTED_API_HEADERS, ...extra }
}

/** Parse and schema-validate a JSON API response cleanly without exposing raw stack traces on HTML/proxy responses. */
export async function parseApiJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  io: CliIO,
  context: string,
): Promise<T | null> {
  let raw: unknown
  try {
    raw = await response.json()
  } catch (error) {
    io.err(`Server returned an invalid JSON response from ${context} (${error instanceof Error ? error.name : 'invalid JSON'}).`)
    return null
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    io.err(`Server returned an unexpected response from ${context}.`)
    return null
  }
  return parsed.data
}

export async function handleErrorResponse(
  response: Response,
  io: CliIO,
  notFoundMessage = 'Thread not found (HTTP 404).',
): Promise<number> {
  if (response.status === 426) {
    io.err('Client upgrade required (HTTP 426). Update the Mikka CLI to continue.')
    return 1
  }
  if (response.status === 401) {
    io.err('Authentication failed (HTTP 401). Check your `mkp_...` / `mksvc_...` token or run `mikka login`.')
    return 1
  }
  if (response.status === 403) {
    io.err('Access denied (HTTP 403). Verify your token scopes (`threads:read` / `threads:write`).')
    return 1
  }
  if (response.status === 404) {
    io.err(notFoundMessage)
    return 1
  }
  const text = response.body ? await response.text() : ''
  const suffix = text ? `: ${text.slice(0, 200)}` : ''
  io.err(`Request failed (HTTP ${response.status})${suffix}`)
  return 1
}
