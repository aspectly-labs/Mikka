import 'server-only'
import { noteGitHubRequest } from '@/lib/dispatch-timing'
import { remainingRequestBudget, requestBudgetSignal, type RequestBudget } from '../request-budget'
import { GitHubAccessError } from './user-access-error'

export type GitHubJsonObject = Record<string, unknown>
const GITHUB_API = 'https://api.github.com'

export function githubJsonObject(value: unknown): GitHubJsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GitHubAccessError('githubUnavailable', 502)
  return value as GitHubJsonObject
}

export function githubNumericId(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value
  throw new GitHubAccessError('githubUnavailable', 502)
}

/**
 * Reads and parses a bounded UTF-8 JSON response body without retaining raw
 * provider bodies or stream errors in thrown exceptions.
 */
export async function readBoundedJsonResponse(
  response: Response,
  options: {
    maxBytes: number
    budget?: RequestBudget
    onError: () => Error
  },
): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw options.onError()
  try {
    let bytes = 0
    const chunks: Uint8Array[] = []
    while (true) {
      if (options.budget) remainingRequestBudget(options.budget)
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > options.maxBytes) throw new Error('response_too_large')
      chunks.push(part.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    await reader.cancel().catch(() => {
      // boundary-fallback: stream reader cancellation during error cleanup must not mask sanitized transport/parse error
    })
    // error-cause: provider response bodies and parse errors can quote private source or credentials.
    throw options.onError()
  } finally {
    reader.releaseLock()
  }
}

export async function githubFetch(
  token: string,
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'PUT'; body?: unknown; budget?: RequestBudget; restVersion?: boolean } = {},
): Promise<Response> {
  try {
    return await fetch(`${GITHUB_API}${path}`, {
      ...(options.method ? { method: options.method } : {}),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.restVersion !== false ? { 'x-github-api-version': '2022-11-28' } : {}),
        'user-agent': 'Mikka',
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      cache: 'no-store', redirect: 'error', signal: options.budget ? requestBudgetSignal(options.budget) : AbortSignal.timeout(10_000),
    })
  // error-cause: transport errors may retain the bearer Authorization header.
  } catch { throw new GitHubAccessError('githubUnavailable', 502) }
}

export async function githubRequest(token: string, path: string, budget?: RequestBudget): Promise<{ data: unknown; next: boolean }> {
  const response = await githubFetch(token, path, { budget })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 401) throw new GitHubAccessError('githubReconnectRequired', 401)
    if (response.status === 403 && response.headers.get('x-ratelimit-remaining') !== '0' && !response.headers.has('retry-after')) throw new GitHubAccessError('githubRepositoryForbidden', 403)
    if (response.status === 404) throw new GitHubAccessError('githubRepositoryForbidden', 403)
    throw new GitHubAccessError('githubUnavailable', 502)
  }
  const data = await readBoundedJsonResponse(response, {
    maxBytes: 4 * 1024 * 1024,
    budget,
    onError: () => new GitHubAccessError('githubUnavailable', 502),
  })
  return { data, next: /rel="next"/.test(response.headers.get('link') ?? '') }
}

export async function githubGet(token: string, path: string, budget?: RequestBudget): Promise<{ data: GitHubJsonObject; next: boolean }> {
  const started = Date.now()
  try {
    const { data, next } = await githubRequest(token, path, budget)
    return { data: githubJsonObject(data), next }
  } finally { noteGitHubRequest(Date.now() - started) }
}
