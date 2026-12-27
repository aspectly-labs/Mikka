import type {ApiSession} from '../api-auth'
import {createRequestScope,runRequestScope} from '../../apps/api/src/context'
import {isRevokedEveScopeError} from './auth'

/** Resolve default Coordinator exactly as the app does, using this request's
 * active Workspace. A supplied invalid selector never becomes a default. */
export async function resolveEveRequestBot(request:Request,session:ApiSession,expectedWorkspaceId?:string) {
  const {z}=await import('zod')
  const supplied=new URL(request.url).searchParams.get('botId')??request.headers.get('x-mikka-bot-id')
  const parsed=supplied===null?null:z.uuid().safeParse(supplied)
  if(parsed&&!parsed.success)return null
  const context=createRequestScope(request)
  // Reuse the app's selection policy: an explicit header is exact, while a
  // stale browser preference falls back to the person's own Workspace.
  return runRequestScope(context,async()=>{
    const {loadWorkspaceContext,WorkspaceError}=await import('../workspace-access')
    try {
      const workspace = (await loadWorkspaceContext(undefined, session.user)).workspace.id
      const { apiWorkspaceAllowed } = await import('../api-auth')
      if ((expectedWorkspaceId !== undefined && expectedWorkspaceId !== workspace) || !apiWorkspaceAllowed(session, workspace)) return null
      if (parsed) {
        const botId = parsed.data.toLowerCase()
        const { assertEveScope } = await import('./scope')
        await assertEveScope({ ownerId: session.user.id, botId, workspaceId: workspace, surface: 'web' })
        return { botId, workspaceId: workspace }
      }
      // Default selection itself reads the Bot with this exact owner and workspace.
      // Check the same Task access as explicit selection, without resolving either twice.
      const [{ requireTaskWorkspace }, { ensureCoordinatorBot }, { pool }, { backfillPersonalChatIfDue }] = await Promise.all([
        import('../task-workspace'), import('../computer/auto-runtime'), import('../db'), import('../coordinator/coordinator-bot'),
      ])
      await requireTaskWorkspace(session.user, workspace)
      const botId = await ensureCoordinatorBot(pool, { userId: session.user.id, workspaceId: workspace })
      await backfillPersonalChatIfDue(session.user.id)
      return { botId, workspaceId: workspace }
    } catch (error) {
      if (error instanceof WorkspaceError || isRevokedEveScopeError(error)) return null
      throw error
    }
  })
}
