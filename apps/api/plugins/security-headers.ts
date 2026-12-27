import { definePlugin } from 'nitro'
import { applySecurityHeaders } from '@mikka/protocol/http-policy'

export default definePlugin(application => {
  const fetch = application.fetch
  application.fetch = async request => applySecurityHeaders(request, await fetch(request))
})
