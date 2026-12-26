/** Scope every chunk to its run, including older rows that lack a prefix. */
const RUN_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i

/** `id` within its run: `<runId>:<id>`. Idempotent, so an id already scoped (a later read, a live row) stays as it is. */
export function runScoped(runId: string, id: string | number) {
  const value = String(id)
  return value.startsWith(`${runId}:`) ? value : `${runId}:${value}`
}

/** The run a scoped id belongs to and the id the run gave it; null for an id no run scoped. */
export function splitRunScoped(id: string): { runId: string; local: string } | null {
  const match = RUN_PREFIX.exec(id)
  return match ? { runId: match[1], local: match[2] } : null
}
