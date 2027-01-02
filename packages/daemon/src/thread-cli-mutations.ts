import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CliIO } from './cli'
import { apiHeaders, handleErrorResponse, parseApiJson, type ResolvedCliConnection, type ThreadCliDeps } from './thread-cli-auth'
import {
  botListResponseSchema,
  createThreadResponseSchema,
  sendResponseSchema,
  stopThreadResponseSchema,
} from './thread-cli-format'

const REPOSITORY_KEY_RE = /^v2\/[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/

async function resolveDefaultBotId(
  connection: ResolvedCliConnection,
  io: CliIO,
  deps: ThreadCliDeps,
): Promise<{ ok: true; botId?: string } | { ok: false; exitCode: number }> {
  const response = await (deps.fetch ?? fetch)(`${connection.serverUrl}/api/v1/bots`, {
    method: 'GET',
    headers: apiHeaders(connection.token),
    redirect: 'error',
    signal: deps.signal,
  })
  // A minimal PAT with `threads:write` only may not carry `bots:read`; defer to the server's default Bot.
  if (response.status === 403) return { ok: true }
  if (!response.ok) return { ok: false, exitCode: await handleErrorResponse(response, io, 'Bots endpoint not found (HTTP 404).') }
  const parsed = await parseApiJson(response, botListResponseSchema, io, '/api/v1/bots')
  if (!parsed) return { ok: false, exitCode: 1 }
  const owned = parsed.bots.filter(bot => bot.ownedByOwner)
  if (owned.length === 1) return { ok: true, botId: owned[0]!.id }
  if (owned.length > 1) {
    io.err('Multiple Bots available. Pass --bot <botId>:')
    for (const bot of owned) io.err(`  ${bot.id}  ${bot.name}`)
    return { ok: false, exitCode: 2 }
  }
  io.err('No active Bot found in this workspace. Create a Factory or pass --bot <botId>.')
  return { ok: false, exitCode: 1 }
}

function parseRepoFlags(repos: string[] | undefined): { ok: true; keys?: string[] } | { ok: false; error: string } {
  if (!repos?.length) return { ok: true }
  const keys: string[] = []
  const seen = new Set<string>()
  for (const raw of repos) {
    const key = raw.trim().toLowerCase()
    if (!REPOSITORY_KEY_RE.test(key) || key.split('/').some(part => part === '.' || part === '..')) {
      return { ok: false, error: 'Invalid --repo key. Expected a repository key such as v2/github.com/owner/repo.' }
    }
    if (seen.has(key)) return { ok: false, error: `Duplicate --repo key: ${key}` }
    seen.add(key)
    keys.push(key)
  }
  return { ok: true, keys }
}

export async function runNewThread(
  connection: ResolvedCliConnection,
  message: string,
  options: { bot?: string; repo?: string[]; plan?: boolean; needsSpec?: boolean; follow?: boolean; key?: string; json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps,
  followThread: (connection: ResolvedCliConnection, threadId: string, options: { follow?: boolean; json?: boolean }, io: CliIO, deps: ThreadCliDeps) => Promise<number>,
): Promise<number> {
  const text = message.trim()
  if (!text) {
    io.err('Expected a non-empty message to start a thread.')
    return 2
  }
  const key = (options.key ?? randomUUID()).trim()
  if (!z.uuid().safeParse(key).success) {
    io.err('Expected --key to be a valid UUID.')
    return 2
  }
  let botId = options.bot?.trim()
  if (botId !== undefined) {
    if (!z.uuid().safeParse(botId).success) {
      io.err('Expected --bot to be a valid UUID.')
      return 2
    }
  } else {
    const resolvedBot = await resolveDefaultBotId(connection, io, deps)
    if (!resolvedBot.ok) return resolvedBot.exitCode
    botId = resolvedBot.botId
  }

  const parsedRepos = parseRepoFlags(options.repo)
  if (!parsedRepos.ok) {
    io.err(parsedRepos.error)
    return 2
  }
  const repositoryKeys = parsedRepos.keys
  const needsSpec = Boolean(options.plan || options.needsSpec)
  if (needsSpec && repositoryKeys && repositoryKeys.length > 1) {
    io.err('--plan requires a single target repository; pass one --repo or omit --plan.')
    return 2
  }
  const repositoryKey = needsSpec && repositoryKeys?.length === 1 ? repositoryKeys[0] : undefined

  const response = await (deps.fetch ?? fetch)(`${connection.serverUrl}/api/v1/threads`, {
    method: 'POST',
    headers: apiHeaders(connection.token, {
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    }),
    body: JSON.stringify({
      message: text,
      ...(botId ? { botId } : {}),
      ...(repositoryKeys ? { repositoryKeys } : {}),
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(needsSpec ? { needsSpec: true } : {}),
    }),
    redirect: 'error',
    signal: deps.signal,
  })
  if (!response.ok) return handleErrorResponse(response, io, 'Bot or environment not found (HTTP 404).')
  const parsed = await parseApiJson(response, createThreadResponseSchema, io, '/api/v1/threads')
  if (!parsed) return 1
  if (options.follow) {
    if (options.json) io.out(JSON.stringify({ event: 'created', data: parsed }))
    else io.out(`Created thread ${parsed.threadId} (bot ${parsed.botId}${parsed.duplicate ? ', duplicate' : ''})`)
    return followThread(connection, parsed.threadId, { follow: true, json: options.json }, io, deps)
  }
  if (options.json) {
    io.out(JSON.stringify(parsed, null, 2))
  } else {
    io.out(`Created thread ${parsed.threadId} (bot ${parsed.botId}${parsed.duplicate ? ', duplicate' : ''})`)
  }
  return 0
}

export async function runSendMessage(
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
  const parsed = await parseApiJson(response, sendResponseSchema, io, `/api/v1/threads/${threadId}/messages`)
  if (!parsed) return 1
  if (options.json) {
    io.out(JSON.stringify(parsed, null, 2))
  } else {
    io.out(`Sent (${delivery}) to thread ${parsed.threadId ?? threadId} (run ${parsed.runId}${parsed.continued ? ', continued' : ''})`)
  }
  return 0
}

export async function runStopThread(
  connection: ResolvedCliConnection,
  threadId: string,
  options: { key?: string; json?: boolean },
  io: CliIO,
  deps: ThreadCliDeps,
): Promise<number> {
  if (!z.uuid().safeParse(threadId).success) {
    io.err('Expected a valid thread UUID.')
    return 2
  }
  const key = options.key ?? `cli_${randomUUID()}`
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    io.err('Invalid --key format.')
    return 2
  }
  const response = await (deps.fetch ?? fetch)(
    `${connection.serverUrl}/api/v1/threads/${encodeURIComponent(threadId)}/stop`,
    {
      method: 'POST',
      headers: apiHeaders(connection.token, { 'Idempotency-Key': key }),
      redirect: 'error',
      signal: deps.signal,
    },
  )
  if (!response.ok) return handleErrorResponse(response, io)
  const parsed = await parseApiJson(response, stopThreadResponseSchema, io, `/api/v1/threads/${threadId}/stop`)
  if (!parsed) return 1
  if (options.json) {
    io.out(JSON.stringify(parsed, null, 2))
  } else if (parsed.alreadyIdle) {
    io.out(`Thread ${parsed.threadId} is already idle.`)
  } else if (parsed.stoppedTurnId) {
    io.out(`Stopped thread ${parsed.threadId} (turn ${parsed.stoppedTurnId})`)
  } else {
    io.out(`Stopped thread ${parsed.threadId} (runs ${parsed.stoppedRunIds.join(', ')})`)
  }
  return 0
}
