/**
 * Batch operations report one outcome per item (ALE-28). A batch that can only
 * succeed or fail as a whole makes the caller guess which part it must retry:
 * one address already in the workspace must not throw away the other nineteen.
 *
 * Nothing here imports: these are the per-item rules, tested in
 * batch-outcome.test.ts.
 */

/** What became of one item of a batch. */
type ItemOutcome<T, R extends string> =
  | ({ item: T; used: true } & { [K in R]?: never })
  | ({ item: T; used: false; reason: R })

/**
 * Why an invitation was skipped instead of created. A pending invitation is not
 * skipped: inviting that address again is how a stale link is renewed, which is
 * what the existing upsert does and what the member list offers.
 */
type InvitationSkip = 'alreadyMember' | 'duplicate'

export type PlannedInvitation = ItemOutcome<string, InvitationSkip>

/**
 * Split the addresses one invitation batch names into the ones to invite and the
 * ones to skip, keeping the caller's order and reporting the reason per address.
 * `members` are the workspace's current member emails, compared
 * case-insensitively as the unique index does.
 */
export function planInvitations(emails: readonly string[], members: ReadonlySet<string>): PlannedInvitation[] {
  const seen = new Set<string>()
  return emails.map(address => {
    const email = address.trim().toLowerCase()
    const skip = seen.has(email) ? 'duplicate' : members.has(email) ? 'alreadyMember' : null
    if (skip) return { item: email, used: false, reason: skip }
    seen.add(email)
    return { item: email, used: true }
  })
}
