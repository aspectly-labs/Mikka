/**
 * Explicit discriminated-union decoder for `decodeURIComponent` on untrusted
 * HTTP headers, cookies, and query fragments.
 */
export function decodeUriComponentResult(
  raw: string,
): { ok: true; value: string } | { ok: false; error: URIError } {
  try {
    return { ok: true, value: decodeURIComponent(raw) }
  } catch (error) {
    if (error instanceof URIError) return { ok: false, error }
    throw error
  }
}
