export { cleanText, isoString, isoUnixSeconds, percentPoints, ratio } from "@mikka/protocol/quota-decode"

export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw Object.assign(new Error("Credential file is not valid JSON"), { cause: error })
  }
}

export const QUOTA_REQUEST_TIMEOUT_MS = 15_000

export function quotaSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS)
  if (!parent) return timeout
  return AbortSignal.any([parent, timeout])
}

/**
 * One GET that does not follow redirects. A redirect would be a place for
 * the Authorization header or session cookie to leave the vendor host.
 * The body is read only on success, and a JSON error becomes null rather
 * than an exception that quotes the payload.
 */
export async function quotaGet(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ status: number; body: unknown | null }> {
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "error",
    signal: quotaSignal(signal),
    headers,
  })
  if (!response.ok) return { status: response.status, body: null }
  const length = Number(response.headers.get("content-length"))
  if (Number.isFinite(length) && length > 1_000_000) {
    return { status: response.status, body: null }
  }
  try {
    return { status: response.status, body: await response.json() }
  } catch {
    return { status: response.status, body: null }
  }
}
