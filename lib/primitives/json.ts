/**
 * Explicit discriminated-union parser for untrusted, persisted, or truncated JSON text.
 *
 * Callers inspect `result.ok` without ad-hoc silent `catch { return null }` blocks.
 */
export function parseJsonResult(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, error }
  }
}
