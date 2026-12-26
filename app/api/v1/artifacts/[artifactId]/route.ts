import { InteropError } from '@/lib/interop/errors'
import { interopApi, param } from '@/lib/interop/http'
import { readInteropArtifact } from '@/lib/interop/artifacts'
import { defineRoute } from '@/lib/primitives/define-route'

/** One artifact version's content, the latest unless `version` is given. */
export const GET = defineRoute<'public', 'none', { artifactId: string }>(
  {
    route: '/api/v1/artifacts/[artifactId]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, params: { artifactId } }) => {
    return interopApi(request, 'artifacts:read', principal => {
      const raw = param(request, 'version')
      const version = raw === undefined ? undefined : Number(raw)
      if (version !== undefined && !Number.isInteger(version)) throw new InteropError('interop_invalid_request')
      return readInteropArtifact(principal, artifactId, version)
    })
  },
)
