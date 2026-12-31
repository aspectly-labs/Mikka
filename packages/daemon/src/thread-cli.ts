import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { HOSTED_API_HEADERS, type Flavor } from '@mikka/protocol'
import type { CliIO } from './cli'
import { loadDeviceFile } from './device-file'
import { canonicalDeviceServer, CLOUD_SERVER } from './device-server'
import { readJson } from './fs-util'
import { accountDataDir, daemonPaths } from './paths'
import {
  createSseParser,
  renderSseFrame,
  renderThreadSnapshot,
  sendResponseSchema,
  threadListResponseSchema,
  threadMessagesResponseSchema,
} from './thread-cli-format'

export { createSseParser } from './thread-cli-format'

export const THREAD_USAGE = `  mikka threads [--limit <n>] [--issue <id>] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>] [--owner-id <id>]
  mikka thread <id> [--follow] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>] [--owner-id <id>]
  mikka send <threadId> <message> [--steer] [--key <key>] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>] [--owner-id <id>]`

const SERVER_URLS: Record<Flavor, string> = {
  prod: CLOUD_SERVER,
  dev: 'http://localhost:4000',
}

export interface ThreadCliDeps {
  fetch?: typeof fetch
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

interface ResolvedCliConnection {
  serverUrl: string
  token: string
}

function readSavedProfile(dataDir: string): { serverUrl?: string; credential?: string } | null {
  const file = daemonPaths(dataDir).device
  if (!existsSync(file)) return null
  const raw = readJson(file)
  if (!raw) return null
  const loaded = loadDeviceFile(raw)
  return { serverUrl: loaded.serverUrl, credential: loaded.credential }
}

/**
 * Resolves the target Mikka server and bearer credential while strictly isolating
 * self-hosted profiles from official cloud and refusing cross-server token reuse.
 */
export function resolveThreadCliConnection(
  values: {
    dev?: boolean
    server?: string
    token?: string
    'data-dir'?: string
    'owner-id'?: string
  },
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; connection: ResolvedCliConnection } | { ok: false; error: string; exitCode: number } {
  const flavor: Flavor = values.dev ? 'dev' : 'prod'
  const explicitServer = values.server ?? env.MIKKA_PUBLIC_URL
  const ownerId = values['owner-id']
  if (ownerId !== undefined && (!ownerId.trim() || ownerId.length > 256)) {
    return { ok: false, error: 'Expected a valid --owner-id.', exitCode: 2 }
  }

  let parsedExplicitServer: string | undefined
  if (explicitServer !== undefined) {
    try { parsedExplicitServer = canonicalDeviceServer(explicitServer) }
    catch { return { ok: false, error: 'Expected an HTTPS or loopback server URL.', exitCode: 2 } }
  }

  const savedFromExplicitDir = values['data-dir'] ? readSavedProfile(values['data-dir']) : null
  let savedServerUrl: string | undefined
  if (savedFromExplicitDir?.serverUrl) {
    try { savedServerUrl = canonicalDeviceServer(savedFromExplicitDir.serverUrl) }
    catch { return { ok: false, error: 'Saved device profile contains an invalid server URL.', exitCode: 1 } }
  }

  const serverUrl = parsedExplicitServer ?? savedServerUrl ?? SERVER_URLS[flavor]
  if (parsedExplicitServer && savedServerUrl && parsedExplicitServer !== savedServerUrl) {
    return {
      ok: false,
      error: 'The selected --data-dir belongs to a different server. Pass matching --server or --token.',
      exitCode: 1,
    }
  }

  let token = values.token ?? env.MIKKA_API_TOKEN
  if (!token) {
    const profileDir = values['data-dir'] ?? accountDataDir(flavor, serverUrl, ownerId ?? null)
    const profile = values['data-dir'] ? savedFromExplicitDir : readSavedProfile(profileDir)
    if (profile?.credential) {
      let profileServer: string | undefined
      if (profile.serverUrl) {
        try { profileServer = canonicalDeviceServer(profile.serverUrl) }
        catch { return { ok: false, error: 'Saved device profile contains an invalid server URL.', exitCode: 1 } }
      }
      if (profileServer && profileServer !== serverUrl) {
        return { ok: false, error: 'The saved credential belongs to a different server.', exitCode: 1 }
      }
      token = profile.credential
    }
  }

  if (!token || /[\r\n\0]/.test(token)) {
    return {
      ok: false,
      error: 'Authentication required. Pass --token <token>, set MIKKA_API_TOKEN, or sign in with `mikka daemon login`.',
      exitCode: 1,
    }
  }
  return { ok: true, connection: { serverUrl, token } }
}

function apiHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...HOSTED_API_HEADERS, ...extra }
}

async function handleErrorResponse(response: Response, io: CliIO): Promise<number> {
  if (response.status === 426) {
    io.err('Client upgrade required (HTTP 426). Update the Mikka CLI to continue.')
    return 1
  }
  if (response.status === 401) {
    io.err('Authentication failed (HTTP 401). Check your --token / MIKKA_API_TOKEN or run `mikka daemon login`.')
    return 1
  }
  if (response.status === 403) {
    io.err('Access denied (HTTP 403). Verify your token scopes (`threads:read` / `threads:write`).')
    return 1
  }
  if (response.status === 404) {
    io.err('Thread not found (HTTP 404).')
    return 1
  }
  const text = response.body ? await response.text() : ''
  const suffix = text ? `: ${text.slice(0, 200)}` : ''
  io.err(`Request failed (HTTP ${response.status})${suffix}`)
  return 1
}

async function runListThreads(
  connection: ResolvedCliConnection,
  options: { limit?: string; issue?: string; json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps,
): Promise<number> {
  const params = new URLSearchParams()
  if (options.limit !== undefined) {
    const parsedLimit = Number(options.limit)
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
      io.err('Expected --limit to be an integer between 1 and 50.')
      return 2
    }
    params.set('limit', String(parsedLimit))
  }
  if (options.issue !== undefined) {
    if (!z.uuid().safeParse(options.issue).success) {
      io.err('Expected --issue to be a valid UUID.')
      return 2
    }
    params.set('issueId', options.issue)
  }
  const query = params.size ? `?${params.toString()}` : ''
  const response = await (deps.fetch ?? fetch)(`${connection.serverUrl}/api/v1/threads${query}`, {
    method: 'GET',
    headers: apiHeaders(connection.token),
    redirect: 'error',
    signal: deps.signal,
  })
  if (!response.ok) return handleErrorResponse(response, io)
  const parsed = threadListResponseSchema.parse(await response.json())
  if (options.json) {
    io.out(JSON.stringify(parsed, null, 2))
    return 0
  }
  if (!parsed.threads.length) {
    io.out('No threads found.')
    return 0
  }
  for (const row of parsed.threads) {
    const id = row.threadId ?? row.rootRunId
    const title = row.title?.trim() || 'Untitled thread'
    io.out(`${id}  [${row.status}]  ${title}  (${row.updatedAt})`)
  }
  return 0
}

async function runViewThread(
  connection: ResolvedCliConnection,
  threadId: string,
  options: { follow?: boolean; json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps,
): Promise<number> {
  if (!z.uuid().safeParse(threadId).success) {
    io.err('Expected a valid thread UUID.')
    return 2
  }
  const httpFetch = deps.fetch ?? fetch
  const encodedId = encodeURIComponent(threadId)

  if (!options.follow) {
    const response = await httpFetch(`${connection.serverUrl}/api/v1/threads/${encodedId}/messages`, {
      method: 'GET',
      headers: apiHeaders(connection.token),
      redirect: 'error',
      signal: deps.signal,
    })
    if (!response.ok) return handleErrorResponse(response, io)
    const parsed = threadMessagesResponseSchema.parse(await response.json())
    if (options.json) io.out(JSON.stringify(parsed, null, 2))
    else renderThreadSnapshot(parsed, io)
    return 0
  }

  const response = await httpFetch(`${connection.serverUrl}/api/v1/threads/${encodedId}/stream`, {
    method: 'GET',
    headers: apiHeaders(connection.token, { Accept: 'text/event-stream' }),
    redirect: 'error',
    signal: deps.signal,
  })
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    if (response.status === 404 && (response.headers.get('content-type') ?? '').includes('application/json')) {
      const body = await response.json() as { error?: string }
      if (body.error === 'interop_not_found') return handleErrorResponse(new Response(null, { status: 404 }), io)
    }
    io.err('Live SSE thread streaming is unavailable on this server; showing latest snapshot without polling.')
    return runViewThread(connection, threadId, { follow: false, json: options.json }, io, deps)
  }
  if (!response.ok) return handleErrorResponse(response, io)
  if (!response.body) {
    io.err('Empty event stream received from server.')
    return 1
  }

  let exitCode = 0
  const parser = createSseParser(frame => {
    if (!renderSseFrame(frame, Boolean(options.json), io)) exitCode = 1
  })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      parser.push(decoder.decode(value, { stream: true }))
    }
    parser.push(decoder.decode())
    parser.end()
  } catch (error) {
    if (!deps.signal?.aborted) throw error
  } finally {
    reader.releaseLock()
  }
  return exitCode
}

async function runSendMessage(
  connection: ResolvedCliConnection,
  threadId: string,
  message: string,
  options: { steer?: boolean; key?: string; json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps,
): Promise<number> {
  if (!z.uuid().safeParse(threadId).success) {
    io.err('Expected a valid thread UUID.')
    return 2
  }
  const text = message.trim()
  if (!text) {
    io.err('Expected a non-empty message to send.')
    return 2
  }
  const key = options.key ?? `cli_${randomUUID()}`
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    io.err('Invalid --key format.')
    return 2
  }
  const delivery = options.steer ? 'steer' : 'queue'
  const response = await (deps.fetch ?? fetch)(
    `${connection.serverUrl}/api/v1/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: 'POST',
      headers: apiHeaders(connection.token, {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      }),
      body: JSON.stringify({ text, key, delivery }),
      redirect: 'error',
      signal: deps.signal,
    },
  )
  if (!response.ok) return handleErrorResponse(response, io)
  const parsed = sendResponseSchema.parse(await response.json())
  if (options.json) {
    io.out(JSON.stringify(parsed, null, 2))
  } else {
    io.out(`Sent (${delivery}) to thread ${parsed.threadId ?? threadId} (run ${parsed.runId}${parsed.continued ? ', continued' : ''})`)
  }
  return 0
}

export async function runThreadCli(
  argv: string[],
  io: CliIO,
  deps: ThreadCliDeps = {},
): Promise<number> {
  let parsedArgs
  try {
    parsedArgs = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        dev: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        follow: { type: 'boolean', short: 'f', default: false },
        steer: { type: 'boolean', default: false },
        limit: { type: 'string' },
        issue: { type: 'string' },
        key: { type: 'string' },
        server: { type: 'string' },
        token: { type: 'string' },
        'data-dir': { type: 'string' },
        'owner-id': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch {
    io.err(THREAD_USAGE)
    return 2
  }

  const { values, positionals } = parsedArgs
  const [command, ...rest] = positionals
  if (values.help || !command) {
    io.out(THREAD_USAGE)
    return values.help ? 0 : 2
  }

  const resolved = resolveThreadCliConnection(values, deps.env)
  if (!resolved.ok) {
    io.err(resolved.error)
    return resolved.exitCode
  }

  if (command === 'threads') {
    if (rest.length > 0) { io.err(THREAD_USAGE); return 2 }
    return runListThreads(resolved.connection, { limit: values.limit, issue: values.issue, json: values.json }, io, deps)
  }
  if (command === 'thread') {
    if (rest.length !== 1) { io.err(THREAD_USAGE); return 2 }
    return runViewThread(resolved.connection, rest[0]!, { follow: values.follow, json: values.json }, io, deps)
  }
  if (command === 'send') {
    if (rest.length < 2) { io.err(THREAD_USAGE); return 2 }
    return runSendMessage(resolved.connection, rest[0]!, rest.slice(1).join(' '), {
      steer: values.steer,
      key: values.key,
      json: values.json,
    }, io, deps)
  }
  io.err(THREAD_USAGE)
  return 2
}
