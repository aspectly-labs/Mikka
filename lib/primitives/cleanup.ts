/**
 * Structured, non-swallowing cleanup and stream teardown primitives.
 *
 * Replaces ad-hoc silent `.catch(() => undefined)` / `// boundary-fallback:`
 * teardown handlers with one canonical boundary that preserves primary outcomes
 * while logging secret-free structured warnings (`errorName` + bounded `errorCode`).
 */

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/

function safeErrorSummary(error: unknown): { errorName: string; errorCode?: string } {
  if (!(error instanceof Error)) {
    return { errorName: 'UnknownError' }
  }
  const errorName = SAFE_IDENTIFIER.test(error.name) ? error.name : 'Error'
  const rawCode = (error as { code?: unknown }).code
  const errorCode = typeof rawCode === 'string' && SAFE_IDENTIFIER.test(rawCode) ? rawCode : undefined
  return errorCode ? { errorName, errorCode } : { errorName }
}

/**
 * Runs a best-effort cleanup or auxiliary side effect that must not mask a
 * primary error or abort the caller. Unexpected failures are logged as a
 * structured warning carrying only non-secret context and error metadata.
 */
export async function bestEffortCleanup(
  label: string,
  fn: () => unknown,
  context?: Record<string, unknown>,
): Promise<void> {
  try {
    await fn()
  } catch (error) {
    console.warn(`[cleanup] ${label} failed`, {
      ...context,
      ...safeErrorSummary(error),
    })
  }
}

/**
 * Drains a ReadableStream to completion so background process pipes do not
 * back-pressure or leak handles, logging unexpected abort/pipe failures.
 */
export async function drainStream(
  stream: ReadableStream<unknown> | null | undefined,
  label = 'stream.drain',
  context?: Record<string, unknown>,
): Promise<void> {
  if (!stream) return
  await bestEffortCleanup(
    label,
    () => stream.pipeTo(new WritableStream({ write() {} })),
    context,
  )
}

/**
 * Cancels an unused HTTP Response body cleanly during teardown so underlying
 * connections return to the pool without masking the primary outcome.
 */
export async function drainResponseBody(
  response: Pick<Response, 'body'>,
  label = 'http.response.drain',
  context?: Record<string, unknown>,
): Promise<void> {
  const { body } = response
  if (!body) return
  await bestEffortCleanup(label, () => body.cancel(), context)
}
