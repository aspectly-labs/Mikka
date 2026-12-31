import { defineChannel, POST } from 'eve/channels'
import { foremanPath } from '../../../../lib/eve/foreman/contract'
import { handleForemanRequest } from '../../../../lib/eve/foreman/channel'

// This channel has no public session, history, attachment or tool routes.
export default defineChannel({
  routes: [POST(foremanPath, async (request, args) => {
    const { foremanHost } = await import('../../../../lib/eve/foreman/host')
    return handleForemanRequest(request, args, foremanHost)
  })],
})
