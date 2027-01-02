import { parseArgs } from 'node:util'
import { z } from 'zod'
import type { CliIO } from './cli'
import {
  apiHeaders,
  handleErrorResponse,
  parseApiJson,
  resolveThreadCliConnection,
  type ResolvedCliConnection,
  type ThreadCliDeps,
} from './thread-cli-auth'
import { runLogin, runLogout } from './thread-cli-login'
import {
  createSseParser,
  renderSseFrame,
  renderThreadSnapshot,
  threadListResponseSchema,
  threadMessagesResponseSchema,
} from './thread-cli-format'
import { runNewThread, runSendMessage, runStopThread } from './thread-cli-mutations'

export type { ThreadCliDeps }

export const THREAD_USAGE = `  mikka login [--token <token> | --token-stdin] [--json] [--server <url>] [--dev] [--data-dir <dir>]
  mikka logout [--json] [--server <url>] [--dev] [--data-dir <dir>]
  mikka threads [--limit <n>] [--issue <id>] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>]
  mikka thread <id> [--follow] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>]
  mikka new <message> [--bot <botId>] [--repo <key>] [--plan|--needs-spec] [--follow] [--key <uuid>] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>]
  mikka send <threadId> <message> [--steer] [--key <key>] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>]
  mikka stop <threadId> [--key <key>] [--json] [--server <url>] [--token <token>] [--dev] [--data-dir <dir>]`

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
  const parsed = await parseApiJson(response, threadListResponseSchema, io, '/api/v1/threads')
  if (!parsed) return 1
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
    const parsed = await parseApiJson(response, threadMessagesResponseSchema, io, `/api/v1/threads/${threadId}/messages`)
    if (!parsed) return 1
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
      try {
        const body = await response.json() as { error?: string }
        if (body.error === 'interop_not_found') return handleErrorResponse(new Response(null, { status: 404 }), io)
      } catch (error) {
        io.err(`Malformed 404 response body (${error instanceof Error ? error.name : 'invalid JSON'}).`)
      }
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
        plan: { type: 'boolean', default: false },
        'needs-spec': { type: 'boolean', default: false },
        'token-stdin': { type: 'boolean', default: false },
        bot: { type: 'string' },
        repo: { type: 'string', multiple: true },
        limit: { type: 'string' },
        issue: { type: 'string' },
        key: { type: 'string' },
        server: { type: 'string' },
        token: { type: 'string' },
        'data-dir': { type: 'string' },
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

  if (command === 'login') {
    if (rest.length > 0) { io.err(THREAD_USAGE); return 2 }
    return runLogin(values, io, deps)
  }
  if (command === 'logout') {
    if (rest.length > 0) { io.err(THREAD_USAGE); return 2 }
    return runLogout(values, io, deps)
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
  if (command === 'new') {
    if (rest.length < 1) { io.err(THREAD_USAGE); return 2 }
    return runNewThread(resolved.connection, rest.join(' '), {
      bot: values.bot,
      repo: values.repo,
      plan: values.plan,
      needsSpec: values['needs-spec'],
      follow: values.follow,
      key: values.key,
      json: values.json,
    }, io, deps, runViewThread)
  }
  if (command === 'send') {
    if (rest.length < 2) { io.err(THREAD_USAGE); return 2 }
    return runSendMessage(resolved.connection, rest[0]!, rest.slice(1).join(' '), {
      steer: values.steer,
      key: values.key,
      json: values.json,
    }, io, deps)
  }
  if (command === 'stop') {
    if (rest.length !== 1) { io.err(THREAD_USAGE); return 2 }
    return runStopThread(resolved.connection, rest[0]!, { key: values.key, json: values.json }, io, deps)
  }
  io.err(THREAD_USAGE)
  return 2
}
