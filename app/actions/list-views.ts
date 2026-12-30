'use server'

// A person's own list state that follows them across devices: pinned pull requests
// (drizzle/20261120045013). Reads and writes stay inside the workspace the caller names and belongs to.
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { pool } from '@/lib/db'
import * as pins from '@/lib/pull-pins'
import { currentWorkspaceActor } from '@/lib/workspace-admin/current'

async function memberId(workspaceId: string) {
  if (!z.uuid().safeParse(workspaceId).success) throw new ActionFailureError('validationGeneric')
  const actor = await currentWorkspaceActor(workspaceId)
  if (actor.workspaceId !== workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  return actor.userId
}

/** The person's pinned PRs here, as githubPullRequestKey values. */
export async function listPullPins(workspaceId: string): Promise<string[]> {
  return pins.listPullPins(pool, await memberId(workspaceId), workspaceId)
}

/** Pins (or unpins) PRs by URL and returns the pins after the change. */
export async function setPullPins(workspaceId: string, urls: string[], pinned: boolean): Promise<ActionResult<{ pins: string[] }, 'pullPinLimit' | 'validationGeneric'>> {
  const result = await pins.setPullPins(pool, await memberId(workspaceId), { workspaceId, urls, pinned })
  if (result === 'invalidInput') return { error: 'validationGeneric' }
  return result === 'pinLimit' ? { error: 'pullPinLimit' } : { pins: result }
}
