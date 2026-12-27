/** Resolve the branch and Environment from the same source row. A refresh
 * cannot change the checkout of a snapshot pinned to no Environment. */
export function continuationCheckout(target: {
  baseBranch: string | null
  sourceBranch: string | null
  sourceExecution: { baseBranch: string | null; environment: { id: string; chosen?: true } | null } | null
}, refreshTaskEnvironment: boolean) {
  const source = target.sourceExecution
  const preserveChosen = Boolean(source?.environment?.chosen)
  const { pinnedEnvironmentId, retainSourceSnapshot } = resolveContinuationEnvironment(source, refreshTaskEnvironment)
  const sourceBranch = source ? source.baseBranch : target.sourceBranch
  return {
    environmentId: pinnedEnvironmentId,
    preserveChosen,
    frozenCheckout: retainSourceSnapshot,
    baseBranch: retainSourceSnapshot || preserveChosen ? sourceBranch : target.baseBranch,
  }
}

/** Refresh can only pick a newer revision of the same Environment. A null pin freezes the original checkout. */
export function resolveContinuationEnvironment(source: { environment: { id: string } | null } | null | undefined, refresh = false) {
  const pinnedEnvironmentId = source ? source.environment?.id ?? null : undefined
  return { pinnedEnvironmentId, retainSourceSnapshot: pinnedEnvironmentId === null || !refresh }
}
