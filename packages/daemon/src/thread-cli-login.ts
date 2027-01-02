import { lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { basename, dirname, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { CliIO } from './cli'
import { writeJsonAtomic } from './fs-util'
import {
  apiHeaders,
  handleErrorResponse,
  isValidInteropToken,
  parseApiJson,
  resolveServerTarget,
  type CliConnectionFlags,
  type ThreadCliDeps,
} from './thread-cli-auth'

const MAX_STDIN_TOKEN_BYTES = 1024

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
    let settled = false
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('error', onError)
      stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      process.stderr.write('\n')
    }
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(value.trim())
    }
    const onEnd = () => finish()
    const onError = (error: Error) => finish(error)
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const ch of text) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') { finish(); return }
        if (ch === '\u0003') { finish(new Error('Login cancelled.')); return }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
        else if (value.length < MAX_STDIN_TOKEN_BYTES) value += ch
      }
    }
    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('error', onError)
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
  if (!token) return { ok: false, error: 'Authentication token is required.', exitCode: 2 }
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

  const me = await parseApiJson(response, meResponseSchema, io, '/api/v1/me')
  if (!me) return 1

  const resolvedDataDir = resolve(target.dataDir)
  const resolvedAuthFile = resolve(resolvedDataDir, 'cli-auth.json')
  if (
    dirname(resolvedAuthFile) !== resolvedDataDir
    || basename(resolvedAuthFile) !== 'cli-auth.json'
    || !resolvedAuthFile.startsWith(resolvedDataDir + sep)
  ) {
    io.err('Refusing to write CLI credentials outside the selected profile directory.')
    return 1
  }
  mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic(resolvedAuthFile, {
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
  const resolvedDataDir = resolve(target.dataDir)
  const resolvedAuthFile = resolve(resolvedDataDir, 'cli-auth.json')
  if (
    dirname(resolvedAuthFile) !== resolvedDataDir
    || basename(resolvedAuthFile) !== 'cli-auth.json'
    || !resolvedAuthFile.startsWith(resolvedDataDir + sep)
  ) {
    io.err('Refusing to remove CLI credentials outside the selected profile directory.')
    return 1
  }
  let existed = false
  try {
    const stat = lstatSync(resolvedAuthFile)
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      io.err('Saved CLI credentials path is not a file; refusing to remove it.')
      return 1
    }
    existed = true
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  if (existed) unlinkSync(resolvedAuthFile)
  if (options.json) {
    io.out(JSON.stringify({ loggedOut: existed, serverUrl: target.serverUrl }, null, 2))
  } else {
    io.out(existed ? `Logged out from ${target.serverUrl}.` : 'Already logged out.')
  }
  return 0
}
