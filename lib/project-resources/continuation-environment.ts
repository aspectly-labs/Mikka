/**
 * Pure zero-dependency Environment binding helper for Thread continuations
 * (ADR 2026-12-06-1325, #4073). Once a Thread is admitted, its Environment ID
 * (including `null` for a non-Environment Thread) is immutable: changing a
 * Task's recommended Environment via `setTaskEnvironment` never redirects or
 * mutates an existing Thread. `refreshTaskEnvironment` may only pick up newer
 * in-place revisions of the Thread's already-bound Environment.
 */
export function resolveContinuationEnvironment(input: {
  sourceEnvironmentId: string | null
  sourceHasExecution: boolean
  sourceEnvironmentChosen: boolean
  refreshTaskEnvironment: boolean
}): { pinnedEnvironmentId: string | null | undefined; retainSourceSnapshot: boolean } {
  if (!input.sourceHasExecution) {
    return { pinnedEnvironmentId: undefined, retainSourceSnapshot: !input.refreshTaskEnvironment }
  }
  if (input.sourceEnvironmentId === null) {
    return { pinnedEnvironmentId: null, retainSourceSnapshot: true }
  }
  return {
    pinnedEnvironmentId: input.sourceEnvironmentId,
    retainSourceSnapshot: !input.refreshTaskEnvironment,
  }
}
