import { randomBytes } from 'node:crypto'
import { hashInvitationToken } from './invitation-preview-token'

/** One outcome per normalized address. Only issued links count toward duplicates. */
export function planInvitations(emails: readonly string[], members: ReadonlySet<string>) {
  const hashes = new Map<string, string>()
  const data: { email: string; path: string }[] = []
  const outcomes = emails.map(email => {
    if (members.has(email)) return { email, created: false, reason: 'alreadyMember' } as const
    if (hashes.has(email)) return { email, created: false, reason: 'duplicate' } as const
    const token = randomBytes(32).toString('hex')
    hashes.set(email, hashInvitationToken(token))
    const path = `/invite/${token}`
    data.push({ email, path })
    return { email, created: true as const, path }
  })
  return { hashes, response: { data, outcomes } }
}
