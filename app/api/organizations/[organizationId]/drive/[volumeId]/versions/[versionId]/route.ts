import { driveResponse } from '@/lib/drive/server'
import { governanceResponse } from '@/lib/governance/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { organizationId: string; volumeId: string; versionId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive/[volumeId]/versions/[versionId]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => governanceResponse(() => driveResponse(request, 'version', params)),
)
