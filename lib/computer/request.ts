import { withBasePath } from '@/lib/base-path'
import { ComputerRequestError } from './request-error'

/** Transport-only seam. Desktop substitutes its main-owned viewer relay while
 * the web keeps the existing endpoint, response and error behavior. */
export async function computerRequest<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const response = await fetch(withBasePath(path), {
    credentials: 'same-origin',
    ...init,
    headers: init?.json === undefined ? init?.headers : { 'content-type': 'application/json', ...init.headers },
    body: init?.json === undefined ? init?.body : JSON.stringify(init.json),
  })
  let body: unknown = null
  if (response.status !== 204) {
    try { body = await response.json() }
    catch (error) { if (!(error instanceof SyntaxError)) throw error }
  }
  if (!response.ok) throw new ComputerRequestError(response.status, body)
  return body as T
}
