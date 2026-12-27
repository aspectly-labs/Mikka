import { z } from 'zod'
import { artifactOutsideToken } from '@/lib/tokens/scope'
import { deleteOwnArtifact } from '@/lib/artifacts/delete'
import { artifactPath } from '@/lib/workspace-navigation'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { defineRoute } from '@/lib/primitives/define-route'

const notFound = () => Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })

/** Remove the owner's file, versions and shares. Storage retries belong to the retirement worker. */
export const DELETE = defineRoute<'session', 'none', { artifactId: string }>(
  {
    route: artifactPath('[artifactId]'),
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
    freshSession: true,
  },
  async ({ user, params }) => {
    const id = z.uuid().safeParse(params.artifactId)
    if (!id.success) return notFound()
    if (await artifactOutsideToken(user, id.data)) return notFound()
    const context = await loadWorkspaceContext(undefined, user)
    if (!await deleteOwnArtifact({ id: user.id, [tokenWorkspace]: context.workspace.id, [enterprisePrincipal]: user[enterprisePrincipal] }, id.data)) return notFound()
    return new Response(null, { status: 204 })
  },
)
