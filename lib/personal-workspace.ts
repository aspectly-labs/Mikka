import 'server-only'
import { stableIdentity } from '@/lib/stable-identity'
import { and, eq, sql } from 'drizzle-orm'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaces, workspaceMembers } from '@/lib/db/workspace-schema'
import { defaultWorkspaceName, type WorkspaceLocale } from '@/lib/workspace-name'

/** The person's one personal workspace (decision 2026-10-31-2130), created on first need. Idempotent. */
export async function ensurePersonalWorkspace(user: { id: string; email: string; name: string }, locale: WorkspaceLocale): Promise<string> {
  const id = await workspaceDb.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`workspace-owner:${user.id}`}, 0))`)
    const [own] = await tx.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.userId, user.id), eq(workspaces.kind, 'personal'))).limit(1)
    if (own) return own.id
    // The sign-up default id when it is free; otherwise (it became a team) a second deterministic id.
    let id = stableIdentity(`orvilo-default:${user.id}`).id
    const [taken] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, id)).limit(1)
    if (taken) id = stableIdentity(`mikka-personal:${user.id}`).id
    await tx.insert(workspaces).values({ id, userId: user.id, name: defaultWorkspaceName(locale, user.name).slice(0, 120), kind: 'personal' }).onConflictDoNothing()
    await tx.insert(workspaceMembers).values({ workspaceId: id, userId: user.id, email: user.email.toLowerCase(), name: user.name, role: 'admin' }).onConflictDoNothing()
    return id
  })
  return id
}

