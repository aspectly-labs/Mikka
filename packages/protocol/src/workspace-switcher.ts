import { z } from 'zod'

const object = z.strictObject

/** One workspace entry exposed by the authenticated workspace discovery read. */
export const workspaceSwitcherChoice = object({
  id: z.uuid(),
  name: z.string().min(1).max(120),
  kind: z.enum(['personal', 'team']),
})

/** Live transport metadata for the owner-wide list channel. Business list content remains owned by each list read. */
export const workspaceSwitcherLive = object({
  ownerId: z.string().min(1),
  workspaceId: z.uuid().nullable(),
})

export const workspaceSwitcherAccount = object({
  id: z.string().min(1),
  email: z.string().min(1),
  choices: z.array(workspaceSwitcherChoice),
})

/** Successful `GET /api/workspace/switcher` output. Arrays are intentionally
 * unpaginated today; payload bounding/cursor policy remains a separate producer gate. */
export const workspaceSwitcherSuccess = object({
  workspace: workspaceSwitcherChoice,
  live: workspaceSwitcherLive,
  /** Authenticated account represented by this request. It is always `accounts[0].id` for hosted-consumer compatibility. */
  currentAccountId: z.string().min(1),
  /** Positional compatibility contract: the authenticated account is first; additional device accounts follow in provider order. */
  accounts: z.array(workspaceSwitcherAccount).min(1),
}).refine(value => value.accounts[0]?.id === value.currentAccountId, { message: 'currentAccountId must identify accounts[0]', path: ['currentAccountId'] })

export const workspaceSwitcherErrorCode = z.enum(['authRequired', 'workspaceAccessDenied', 'workspaceMembershipSuspended', 'workspaceReadFailed'])
export const workspaceSwitcherError = object({
  error: z.string().min(1),
  code: workspaceSwitcherErrorCode,
})

export type WorkspaceSwitcherChoice = z.infer<typeof workspaceSwitcherChoice>
export type WorkspaceSwitcherLive = z.infer<typeof workspaceSwitcherLive>
export type WorkspaceSwitcherAccount = z.infer<typeof workspaceSwitcherAccount>
export type WorkspaceSwitcherSuccess = z.infer<typeof workspaceSwitcherSuccess>
export type WorkspaceSwitcherError = z.infer<typeof workspaceSwitcherError>
