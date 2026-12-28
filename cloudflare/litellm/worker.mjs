// Private model egress reached only through the API Worker's LITELLM binding.
import { createHash } from 'node:crypto'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { Container, getContainer } from '@cloudflare/containers'
export { ContainerProxy } from '@cloudflare/containers'
import { converterCompatibilityRequest, converterRequest } from './request.mjs'
import { subscriptionChatRequest } from './subscription-chat.mjs'
import { subscriptionChatHost, subscriptionChatUrl } from '@mikka/protocol/subscription-chat-route'

const startupDigestKey = 'litellm.startup.sha256'
const roles = ['mikka-default', 'mikka-title', 'mikka-planning', 'mikka-decision']

// Only the deployment list actually passed to LiteLLM can identify an alias.
// Do not infer a Gateway tariff from another provider's model name.
function roleAssignments(raw) {
  let rows
  try { rows = JSON.parse(raw) } catch { throw new Error('LITELLM_CONFIGURATION_INVALID') }
  // An exact replacement for a fixed route in config.yaml would route an
  // already quoted request using different credentials or a different tariff.
  const reserved = /^(?:mikka-credits|mikka-native-responses|openai|anthropic)\//
  if (!Array.isArray(rows) || rows.some(row => typeof row?.model_name !== 'string'
    || row.model_name.includes('*') || reserved.test(row.model_name))) throw new Error('LITELLM_CONFIGURATION_INVALID')
  const assignments = {}
  for (const role of roles) {
    const targets = rows.filter(row => row.model_name === role)
    if (targets.length !== 1) continue
    const { litellm_params: params, model_info: info } = targets[0]
    if (params?.api_key !== 'os.environ/AI_GATEWAY_API_KEY' || typeof params.model !== 'string'
      || Object.keys(params).some(key => !['model', 'api_key', 'api_base', 'reasoning_effort'].includes(key))) continue
    if (role === 'mikka-decision') {
      const namespace = /^openai\/([a-z0-9.-]+)\/[a-z0-9._:-]+$/.exec(params.model)?.[1]
      if (!namespace || params.api_base !== 'os.environ/VERCEL_AI_GATEWAY_API_BASE' || info?.mode !== 'decisions'
        || typeof info.base_model !== 'string') continue
      const id = info.base_model.includes('/') ? info.base_model : namespace + '/' + info.base_model
      if (id.startsWith(namespace + '/')) assignments[role] = id
    } else if (!('api_base' in params) && (!info?.mode || info.mode === 'chat') && params.model.startsWith('vercel_ai_gateway/')) {
      assignments[role] = params.model.slice('vercel_ai_gateway/'.length)
    }
  }
  return assignments
}

export class LiteLlm extends Container {
  #modelsDigest
  #startupDigest
  #roles
  defaultPort = 4000
  // Stateless: it sleeps when idle and the next request wakes it.
  sleepAfter = '5m'
  // Provider endpoints are public HTTPS services.
  enableInternet = true

  constructor(ctx, env) {
    super(ctx, env)
    if (typeof env.LITELLM_MASTER_KEY !== 'string' || env.LITELLM_MASTER_KEY.length < 32) throw new Error('LITELLM_CONFIGURATION_INVALID')
    this.envVars = {
      LITELLM_MASTER_KEY: env.LITELLM_MASTER_KEY,
      ...(env.MIKKA_LITELLM_MODELS && { MIKKA_LITELLM_MODELS: env.MIKKA_LITELLM_MODELS }),
      AI_GATEWAY_API_KEY: env.AI_GATEWAY_API_KEY ?? '',
      NEON_AI_GATEWAY_BASE_URL: env.NEON_AI_GATEWAY_BASE_URL ?? '',
      NEON_AI_GATEWAY_TOKEN: env.NEON_AI_GATEWAY_TOKEN ?? '',
      ...(env.SUBSCRIPTION_API && { MIKKA_SUBSCRIPTION_CPA_CHAT_URL: subscriptionChatUrl,
        MIKKA_LITELLM_PRIVATE_CA_FILE: '/etc/cloudflare/certs/cloudflare-containers-ca.crt' }),
    }

    const assignments = roleAssignments(this.envVars.MIKKA_LITELLM_MODELS ?? '[]')
    this.#roles = env.AI_GATEWAY_API_KEY ? assignments : {}
    this.#modelsDigest = createHash('sha256').update(this.envVars.MIKKA_LITELLM_MODELS ?? '').digest('hex')
    // Only the container needs to detect rotated credentials. The catalog revision stays public.
    this.#startupDigest = createHash('sha256').update(JSON.stringify(this.envVars)).digest('hex')
    ctx.blockConcurrencyWhile(async () => {
      if (ctx.container.running && ctx.storage.kv.get(startupDigestKey) === this.#startupDigest) return
      // If the replacement fails readiness, rollback must not trust the previous digest.
      ctx.storage.kv.delete(startupDigestKey)
      if (ctx.container.running) await this.destroy()
    })
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    const catalog = request.method === 'GET' && path === '/v1/mikka/catalog'
    if (!catalog && (request.method !== 'POST' || request.headers.get('accept') !== 'application/vnd.mikka.role+json')) return super.fetch(request)
    if (request.headers.get('authorization') !== 'Bearer ' + this.envVars.LITELLM_MASTER_KEY || request.headers.has('x-litellm-api-key'))
      return new Response(null, { status: 403 })
    if (catalog) {
      const response = await super.fetch(request)
      if (!response.ok) return response
      const { data } = await response.json()
      const roles = Object.fromEntries(Object.entries(this.#roles).filter(([, id]) => {
        const matches = data.filter(item => item?.id === id)
        return matches.length === 1 && matches[0].pricing
      }))
      return Response.json({ data, roles, revision: this.#modelsDigest }, { headers: { 'cache-control': 'no-store' } })
    }
    const body = await request.json()
    const alias = Object.keys(this.#roles).find(name => body?.model === name + '@' + this.#modelsDigest)
    if (!alias || path !== (alias === 'mikka-decision' ? '/v1/decisions' : '/v1/chat/completions'))
      return new Response(null, { status: 412, headers: { 'x-mikka-role-unsent': '1' } })
    const headers = new Headers(request.headers)
    headers.delete('accept')
    headers.delete('content-length')
    body.model = alias
    const response = await super.fetch(new Request(request.url, { method: 'POST', headers, body: JSON.stringify(body), signal: request.signal }))
    // Only this pre-dispatch check can prove no provider received the request.
    if (!response.headers.has('x-mikka-role-unsent')) return response
    const clean = new Response(response.body, response)
    clean.headers.delete('x-mikka-role-unsent')
    return clean
  }

  async startAndWaitForPorts(ports, cancellationOptions, startOptions) {
    if (this.env?.SUBSCRIPTION_API)
      await this.ctx.container.interceptOutboundHttps(subscriptionChatHost, this.ctx.exports.SubscriptionChatOutbound)

    // LiteLLM can take longer than the SDK's 20-second port deadline on a cold instance.
    await super.startAndWaitForPorts(ports, { portReadyTimeoutMS: 50_000, ...cancellationOptions }, startOptions)
    this.ctx.storage.kv.put(startupDigestKey, this.#startupDigest)
  }
}

export class SubscriptionChatOutbound extends WorkerEntrypoint {
  fetch(request) { return subscriptionChatRequest(request, this.env.SUBSCRIPTION_API) }
}

export default class LiteLlmService extends WorkerEntrypoint {
  async fetch(request) {
    const forwarded = converterRequest(request)
    if (!forwarded) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
    // One shared instance: every request is independent.
    return getContainer(this.env.LITELLM_CONTAINER, 'shared').fetch(await converterCompatibilityRequest(forwarded))
  }
}
