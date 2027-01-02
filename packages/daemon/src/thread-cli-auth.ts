import { existsSync, rmSync } from 'node:fs'
import { z } from 'zod'
import { HOSTED_API_HEADERS, type Flavor } from '@mikka/protocol'
import type { CliIO } from './cli'
import { loadDeviceFile } from './device-file'
import { canonicalDeviceServer, CLOUD_SERVER } from './device-server'
import { readJson, writeJsonAtomic } from './fs-util'
import { accountDataDir, daemonPaths } from './paths'

const SERVER_URLS: Record<Flavor, string> = {
  prod: CLOUD_SERVER,
  dev: 'http://localhost:4000',
}

const INTEROP_TOKEN_RE = /^(?:mkp_|mksvc_)[A-Za-z0-9_-]+$/i
const MAX_STDIN_TOKEN_BYTES = 1024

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

const meResponseSchema = z.discriminatedUnion('principalKind', [
  z.object({
    principalKind: z.literal('account'),
    workspaceId: z.string(),
    userId: z.string(),
    email: z.string().optional(),
    scopes: z.array(z.string()),
    apiVersion: z.number().int(),
  }),
  z.object({
    principalKind: z.literal('service'),
    workspaceId: z.string(),
    serviceIdentityId: z.string(),
    scopes: z.array(z.string()),
    apiVersion: z.number().int(),
  }),
])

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

function isValidInteropToken(token: string): boolean {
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

function readSavedCliAuth(dataDir: string): CliAuthRead {
  const file = daemonPaths(dataDir).cliAuth
  if (!existsSync(file)) return { state: 'missing' }
  const parsed = cliAuthFileSchema.safeParse(readJson(file))
  if (!parsed.success || !isValidInteropToken(parsed.data.token)) return { state: 'invalid' }
  try {
    return { state: 'valid', serverUrl: canonicalDeviceServer(parsed.data.serverUrl), auth: parsed.data }
  } catch {
    return { state: 'invalid' }
  }
}

function resolveServerTarget(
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

  let deviceServerUrl: string | undefined
  let explicitDirAuth: CliAuthRead = { state: 'missing' }
  if (values['data-dir']) {
    const device = readSavedDeviceServer(values['data-dir'])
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

    explicitDirAuth = readSavedCliAuth(values['data-dir'])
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
  const dataDir = values['data-dir'] ?? accountDataDir(flavor, serverUrl, null, env)
  const savedAuth = values['data-dir'] ? explicitDirAuth : readSavedCliAuth(dataDir)
  return { ok: true, serverUrl, dataDir, explicitServer, savedAuth }
}

/**
 * Resolves the target Mikka server and `/api/v1` bearer token (`mkp_` PAT or `mksvc_` service key).
 * Precedence: explicit `--token` -> `MIKKA_API_TOKEN` -> saved `cli-auth.json` for that exact server.
 * Self-hosted profiles stay strictly isolated from official cloud and refuse cross-server token reuse.
 */
export function resolveThreadCliConnection(
  values: CliConnectionFlags,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; connection: ResolvedCliConnection } | { ok: false; error: string; exitCode: number } {
  const target = resolveServerTarget(values, env, false)
  if (!target.ok) return target

  const explicitToken = (values.token ?? env.MIKKA_API_TOKEN)?.trim()
  if (explicitToken) {
    if (!isValidInteropToken(explicitToken)) {
      return {
        ok: false,
        error: 'Invalid API token for `/api/v1/threads`. Expected a Personal Access Token (`mkp_...`) or service key (`mksvc_...`), not a daemon device credential.',
        exitCode: 1,
      }
    }
    return { ok: true, connection: { serverUrl: target.serverUrl, token: explicitToken } }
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

async function readTokenFromStdin(): Promise<string> {
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array)
    bytes += buf.byteLength
    if (bytes > MAX_STDIN_TOKEN_BYTES) throw new Error('Token input exceeded maximum length.')
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function promptHiddenToken(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('Provide a token via --token, --token-stdin, or MIKKA_API_TOKEN in non-interactive shells.')
  }
  process.stderr.write(prompt)
  const stdin = process.stdin
  const wasRaw = stdin.isRaw
  stdin.setRawMode(true)
  stdin.resume()
  return new Promise<string>((resolve, reject) => {
    let value = ''
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      process.stderr.write('\n')
    }
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const ch of text) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup()
          resolve(value.trim())
          return
        }
        if (ch === '\u0003') {
          cleanup()
          reject(new Error('Login cancelled.'))
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1)
        } else if (value.length < MAX_STDIN_TOKEN_BYTES) {
          value += ch
        }
      }
    }
    stdin.on('data', onData)
  })
}

async function acquireLoginToken(
  options: { token?: string; 'token-stdin'?: boolean },
  env: NodeJS.ProcessEnv,
  deps: ThreadCliDeps,
): Promise<{ ok: true; token: string } | { ok: false; error: string; exitCode: number }> {
  if (options.token !== undefined && options['token-stdin']) {
    return { ok: false, error: 'Pass either --token or --token-stdin, not both.', exitCode: 2 }
  }
  let rawToken: string | undefined = options.token
  if (rawToken === undefined && options['token-stdin']) {
    try {
      rawToken = await (deps.readStdin ?? readTokenFromStdin)()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Failed to read token from stdin.', exitCode: 2 }
    }
  }
  if (rawToken === undefined) rawToken = env.MIKKA_API_TOKEN
  if (rawToken === undefined) {
    try {
      rawToken = await (deps.promptSecret ?? promptHiddenToken)('Mikka API token (mkp_... or mksvc_...): ')
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Login prompt cancelled.', exitCode: 2 }
    }
  }
  const token = rawToken.trim()
  if (!token) {
    return { ok: false, error: 'Authentication token is required.', exitCode: 2 }
  }
  if (!isValidInteropToken(token)) {
    return {
      ok: false,
      error: 'Invalid API token. Expected a Personal Access Token (`mkp_...`) or service key (`mksvc_...`), not a daemon device credential.',
      exitCode: 1,
    }
  }
  return { ok: true, token }
}

/** Verify a `/api/v1` bearer token against `GET /api/v1/me` and store it in `0600` `cli-auth.json`. */
export async function runLogin(
  options: CliConnectionFlags & { 'token-stdin'?: boolean; json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const target = resolveServerTarget(options, env, true)
  if (!target.ok) {
    io.err(target.error)
    return target.exitCode
  }
  const acquired = await acquireLoginToken(options, env, deps)
  if (!acquired.ok) {
    io.err(acquired.error)
    return acquired.exitCode
  }

  const response = await (deps.fetch ?? fetch)(`${target.serverUrl}/api/v1/me`, {
    method: 'GET',
    headers: apiHeaders(acquired.token),
    redirect: 'error',
    signal: deps.signal,
  })
  if (!response.ok) return handleErrorResponse(response, io, 'Identity endpoint not found (HTTP 404).')

  let rawBody: unknown
  try {
    rawBody = await response.json()
  } catch (error) {
    io.err(`Server returned an invalid JSON response from /api/v1/me (${error instanceof Error ? error.name : 'invalid JSON'}).`)
    return 1
  }
  const parsed = meResponseSchema.safeParse(rawBody)
  if (!parsed.success) {
    io.err('Server returned an unexpected `/api/v1/me` response.')
    return 1
  }
  const me = parsed.data
  const authFile = daemonPaths(target.dataDir).cliAuth
  writeJsonAtomic(authFile, {
    serverUrl: target.serverUrl,
    token: acquired.token,
    principalKind: me.principalKind,
    workspaceId: me.workspaceId,
    ...(me.principalKind === 'account' ? { userId: me.userId } : { serviceIdentityId: me.serviceIdentityId }),
    ...(me.principalKind === 'account' && me.email ? { email: me.email } : {}),
    scopes: me.scopes,
  })

  if (options.json) {
    io.out(JSON.stringify({
      loggedIn: true,
      serverUrl: target.serverUrl,
      principalKind: me.principalKind,
      workspaceId: me.workspaceId,
      ...(me.principalKind === 'account' ? { userId: me.userId } : { serviceIdentityId: me.serviceIdentityId }),
      ...(me.principalKind === 'account' && me.email ? { email: me.email } : {}),
      scopes: me.scopes,
      apiVersion: me.apiVersion,
    }, null, 2))
    return 0
  }
  const actor = me.principalKind === 'account'
    ? (me.email ? `${me.email} (${me.userId})` : me.userId)
    : `service ${me.serviceIdentityId}`
  io.out(`Logged in to ${target.serverUrl} as ${actor} (workspace ${me.workspaceId}).`)
  return 0
}

/** Remove saved CLI credentials for the selected server profile without touching `device.json`. */
export async function runLogout(
  options: CliConnectionFlags & { json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const target = resolveServerTarget(options, env, true)
  if (!target.ok) {
    io.err(target.error)
    return target.exitCode
  }
  const authFile = daemonPaths(target.dataDir).cliAuth
  const existed = existsSync(authFile)
  if (existed) rmSync(authFile, { force: true })
  if (options.json) {
    io.out(JSON.stringify({ loggedOut: existed, serverUrl: target.serverUrl }, null, 2))
  } else {
    io.out(existed ? `Logged out from ${target.serverUrl}.` : 'Already logged out.')
  }
  return 0
}
