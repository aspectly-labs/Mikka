import 'server-only'

/** Existing issue tool receipts can still carry work from earlier releases.
 * Sync and scope no longer do anything. A wake still needs to reach its owner. */
export type IssueEffect = { kind: 'sync' | 'scope'; issueId: string } | { kind: 'wake'; userId: string }

export async function runIssueEffect(effect: IssueEffect) {
  if (effect.kind === 'wake') return (await import('@/lib/coordinator/wake')).wakeCoordinator(effect.userId)
}
