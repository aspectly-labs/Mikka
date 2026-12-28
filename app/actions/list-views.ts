'use server'

// A person's own list state that follows them across devices: pinned pull requests
// (drizzle/20261120045013). Reads and writes stay inside the workspace the caller names and belongs to.
import { z } from 'zod'
import { headers } from '@/lib/server-runtime/headers'
import { auth } from '@/lib/auth'
import { ActionFailureError } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { loadWorkspaceContext } from '@/lib/workspace-access'

async function member(workspaceId: unknown) {
  const parsed = z.uuid().safeParse(workspaceId)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session?.user) throw new ActionFailureError('authRequired')
  const context = await loadWorkspaceContext(parsed.data, session.user)
  if (context.workspace.id !== parsed.data) throw new ActionFailureError('workspaceAccessDenied')
  const { pool } = await import('@/lib/db')
  return { userId: session.user.id, workspaceId: parsed.data, pool }
}

/** The person's pinned PRs here, as githubPullRequestKey values. */
export async function listPullPins(workspaceId: string): Promise<string[]> {
  const { userId, pool } = await member(workspaceId)
  return (await import('@/lib/pull-pins')).listPullPins(pool, userId, workspaceId)
}

/** Pins (or unpins) PRs by URL and returns the pins after the change. */
export async function setPullPins(workspaceId: string, urls: string[], pinned: boolean): Promise<ActionResult<{ pins: string[] }, 'pullPinLimit' | 'validationGeneric'>> {
  const { userId, pool } = await member(workspaceId)
  const pins = await import('@/lib/pull-pins')
  const input = pins.pullPinsInput.safeParse({ workspaceId, urls, pinned })
  if (!input.success) return { error: 'validationGeneric' }
  const result = await pins.setPullPins(pool, userId, input.data)
  return result === 'pinLimit' ? { error: 'pullPinLimit' } : { pins: result }
}
