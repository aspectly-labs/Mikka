'use server'

import { runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { requireUser } from '@/lib/issue-access'
import { readPreferences, savePreferences } from '@/lib/preferences'
import { clearFacts, correctFact, memoryAutoApprove } from '@/lib/profile/store'
import { addMemoryFact, mayCorrectMemoryFact, readMemoryView, removeMemoryFact, reviewMemoryFact, setMemoryFactScope, undoMemoryFact } from '@/lib/profile/memory'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import type { MemoryScope } from '@/lib/profile/memory'
import { withTaskWorkspace } from '@/lib/task-workspace'

// 记忆 (R-73): the signed-in person's own facts only; nothing here takes
// another person. Scope uses the authenticated workspace selection and checks
// current membership.

/** The switch, the facts shown (at most 500) and how many active facts there are in all. */
export async function getMemory() {
  const user = await requireUser()
  const [preferences, autoApprove, context] = await Promise.all([readPreferences(user.id), memoryAutoApprove(user.id), loadWorkspaceContext(undefined, user)])
  return { enabled: preferences.memoryEnabled, autoApprove, ...await readMemoryView(user, context.workspace.id, context.choices) }
}

export async function setMemory(enabled: boolean) {
  const user = await requireUser()
  await savePreferences(user.id, { memoryEnabled: enabled })
}

/** 删除全部记忆: removes every fact (soft delete, as removeFact) and returns how many active ones went. */
export async function clearMemory(): Promise<ActionResult<{ removed: number }>> {
  return runAction(async () => {
    const user = await requireUser()
    return { removed: await clearFacts(user.id) }
  })
}

export async function removeFact(id: string) {
  const user = await requireUser()
  const context = await loadWorkspaceContext(undefined, user)
  return removeMemoryFact(user, context.workspace.id, id)
}

export async function updateFact(id: string, subject: string) {
  const user = await requireUser()
  const context = await loadWorkspaceContext(undefined, user)
  return withTaskWorkspace(user, context.workspace.id, async () => {
    if (!await mayCorrectMemoryFact(user, context.workspace.id, id, subject)) return false
    return correctFact(user.id, id, subject)
  })
}

export async function addFact(input: Parameters<typeof addMemoryFact>[2]) {
  const user = await requireUser()
  const context = await loadWorkspaceContext(undefined, user)
  return addMemoryFact(user, context.workspace.id, input)
}

export async function reviewFact(id: string, decision: 'approve' | 'reject') {
  const user = await requireUser()
  const context = await loadWorkspaceContext(undefined, user)
  return reviewMemoryFact(user, context.workspace.id, id, decision)
}

export async function setFactScope(id: string, scope: MemoryScope) {
  const user = await requireUser()
  const context = await loadWorkspaceContext(undefined, user)
  return setMemoryFactScope(user, context.workspace.id, id, scope)
}

export async function undoRemoveFact(id: string) {
  const user = await requireUser()
  const context = await loadWorkspaceContext(undefined, user)
  return undoMemoryFact(user, context.workspace.id, id)
}
