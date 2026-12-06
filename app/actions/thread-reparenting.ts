'use server'

import { headers } from '@/lib/server-runtime/headers'
import { ActionFailureError } from '@/lib/action-error'
import { auth } from '@/lib/auth'
import { loadWorkspaceContext } from '@/lib/workspace-context'
import { reparentThread, type ReparentThreadResult } from '@/lib/thread-reparenting'

/**
 * Reparent an owned work Thread within the same Environment, detach it to
 * standalone (`targetBotId: null`), or attach a standalone Thread to a Bot in
 * the same Environment (ADR 2026-12-06-1325, #4073).
 */
export async function reparentOwnedThread(input: {
  threadId: string
  targetBotId: string | null
}): Promise<ReparentThreadResult> {
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session?.user) throw new ActionFailureError('authRequired')
  const context = await loadWorkspaceContext(undefined, session.user)
  return reparentThread({ ownerId: session.user.id, workspaceId: context.workspace.id }, input)
}
