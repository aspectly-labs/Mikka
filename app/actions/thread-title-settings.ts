'use server'

import { db } from '@/lib/db'
import { readTitleSettings } from '@/lib/settings/runtime'
import { currentWorkspaceActor } from '@/lib/workspace-admin/current'
import { settingsWorkspaceAction } from '@/lib/workspace-admin/settings-action'

export async function getThreadTitleSettings(workspaceId?: string) {
  return settingsWorkspaceAction(async () => {
    const actor = await currentWorkspaceActor(workspaceId)
    const { workspace, mine } = await readTitleSettings(db, actor)
    return { workspace, mine, admin: actor.role === 'admin' }
  })
}
