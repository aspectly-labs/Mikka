import { withBasePath } from '@/lib/base-path'
import type { ThreadReadChange } from './thread-reads'

export class ThreadReadRejectedError extends Error {
  constructor(readonly status: number) {
    super(`Thread read state: ${status}`)
    this.name = 'ThreadReadRejectedError'
  }
}

const rejectedCodesByStatus: Readonly<Record<number, readonly string[]>> = {
  401: ['authRequired'],
  403: ['originNotAllowed', 'patNotAllowed', 'humanSessionRequired', 'workspaceAccessDenied'],
  404: ['conversationNotFound'],
  422: ['invalidInput'],
}

export async function setThreadRead(change: ThreadReadChange) {
  const result = await fetch(withBasePath('/api/conversations/read-state'), {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change),
  })
  const failure = `Thread read state: ${result.status}`
  const refusalCodes = rejectedCodesByStatus[result.status]
  const mediaType = result.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (result.redirected || mediaType !== 'application/json' || (!result.ok && !refusalCodes)) throw new Error(failure)

  let receipt: unknown
  try {
    receipt = await result.json()
  } catch (cause) {
    throw new Error(failure, { cause })
  }
  if (typeof receipt === 'object' && receipt !== null) {
    if (result.ok && 'ok' in receipt && receipt.ok === true) return
    if (refusalCodes && 'error' in receipt && typeof receipt.error === 'string' && refusalCodes.includes(receipt.error)) {
      throw new ThreadReadRejectedError(result.status)
    }
  }
  throw new Error(failure)
}
