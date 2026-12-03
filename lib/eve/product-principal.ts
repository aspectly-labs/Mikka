import type { EveScope } from './scope'

export async function asProductPrincipal<T>(scope: EveScope, work: () => Promise<T>) {
  const { actAs } = await import('../acting-user')
  const { tokenWorkspace } = await import('../tokens/principal')
  return actAs({ id: scope.ownerId, [tokenWorkspace]: scope.workspaceId }, work)
}
