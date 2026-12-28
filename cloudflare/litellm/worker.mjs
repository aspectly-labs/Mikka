// Private model egress reached only through the API Worker's LITELLM binding.
import { createHash } from 'node:crypto'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { Container, getContainer } from '@cloudflare/containers'
export { ContainerProxy } from '@cloudflare/containers'
import { converterCompatibilityRequest, converterRequest } from './request.mjs'
import { subscriptionChatRequest } from './subscription-chat.mjs'
import { subscriptionChatHost, subscriptionChatUrl } from '@mikka/protocol/subscription-chat-route'

const modelsDigestKey = 'litellm.models.sha256'

export class LiteLlm extends Container {
  #modelsDigest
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

    // A healthy container can outlive the Worker that supplied its startup environment.
    this.#modelsDigest = createHash('sha256').update(this.envVars.MIKKA_LITELLM_MODELS ?? '').digest('hex')
    ctx.blockConcurrencyWhile(async () => {
      if (ctx.container.running && ctx.storage.kv.get(modelsDigestKey) === this.#modelsDigest) return
      // If the replacement fails readiness, rollback must not trust the previous digest.
      ctx.storage.kv.delete(modelsDigestKey)
      if (ctx.container.running) await this.destroy()
    })
  }

  async startAndWaitForPorts(ports, cancellationOptions, startOptions) {
    if (this.env?.SUBSCRIPTION_API)
      await this.ctx.container.interceptOutboundHttps(subscriptionChatHost, this.ctx.exports.SubscriptionChatOutbound)

    // LiteLLM can take longer than the SDK's 20-second port deadline on a cold instance.
    await super.startAndWaitForPorts(ports, { portReadyTimeoutMS: 50_000, ...cancellationOptions }, startOptions)
    this.ctx.storage.kv.put(modelsDigestKey, this.#modelsDigest)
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
