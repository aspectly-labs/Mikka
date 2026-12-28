import { probeEvePreviewStore } from '@mikka/protocol/eve-preview-store'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { Container } from '@cloudflare/containers'
import { internalOnlyPath } from '@mikka/protocol/internal-api-routes'
import { apiRequest, subscriptionChatToApi } from './request.mjs'
import { applicationEnvironment } from './environment.mjs'
import { configureTaskBridge, taskMachine } from './task-machine.mjs'
import { liteLlmRequest } from '@mikka/protocol/model-gateway-routes'
import { businessWorkflowDelivery, businessWorldRequest, eveServiceRequest, githubRedeliveryRequest, publicWorkflowDispatch } from './services.mjs'
import { brokerRequest, identityRequest } from '../../credential-identity/transport.mjs'
import { legacyDaemonEdgeResponse } from '@mikka/protocol/daemon-edge-cutoff'
import { GITHUB_REDELIVERY_HOSTNAME } from '@mikka/protocol/host-constants'
export { ContainerProxy } from '@cloudflare/containers'

export class BusinessApi extends Container {
  defaultPort = 3000
  sleepAfter = '5m'
  enableInternet = true

  constructor(ctx, env) {
    super(ctx, env)
    this.envVars = applicationEnvironment(env)
    if (env.EVE_SERVICE || env.BUSINESS_WORLD || env.CREDENTIAL_IDENTITY || env.LITELLM || env.GITHUB_REDELIVERY) this.envVars.NODE_EXTRA_CA_CERTS = '/etc/cloudflare/certs/cloudflare-containers-ca.crt'
    if (env.CREDENTIAL_IDENTITY || env.CREDENTIAL_BROKER) {
      if (!env.CREDENTIAL_IDENTITY || !env.CREDENTIAL_BROKER) throw new Error('CREDENTIAL_API_CONFIGURATION_INVALID')
      this.envVars.CREDENTIAL_RUNTIME = 'cloudflare'
      for (const name of ['CREDENTIAL_ENVIRONMENT', 'CREDENTIAL_APP_ROLE_ARN', 'CREDENTIAL_KMS_KEY_ARN', 'AWS_REGION']) {
        if (typeof env[name] !== 'string' || !env[name]) throw new Error('CREDENTIAL_API_CONFIGURATION_INVALID')
        this.envVars[name] = env[name]
      }
    }
    if (env.EVE_SERVICE) this.envVars.MIKKA_EVE_ORIGIN = 'https://eve.internal'
    // The protocol converter is a private service; the master key arrives as the API's own secret.
    if (env.LITELLM) this.envVars.MIKKA_LITELLM_URL = 'https://litellm.internal'
    if (env.BUSINESS_WORLD) {
      this.envVars.WORKFLOW_TARGET_WORLD = '/app/world-business.mjs'
      let token = ctx.storage.kv.get('business-world.capability')
      if (!token) {
        token = crypto.randomUUID() + crypto.randomUUID()
        ctx.storage.kv.put('business-world.capability', token)
      }
      this.envVars.MIKKA_BUSINESS_WORLD_TOKEN = token
    }
    if (env.TASK_MACHINE) configureTaskBridge(this, ctx)
  }

  async configurePrivateHttps() {
    if (this.env.CREDENTIAL_IDENTITY) await this.ctx.container.interceptOutboundHttps('identity.internal', this.ctx.exports.CredentialIdentityOutbound)
    if (this.env.CREDENTIAL_BROKER) await this.ctx.container.interceptOutboundHttps('broker.internal', this.ctx.exports.CredentialBrokerOutbound)
    if (this.env.EVE_SERVICE) await this.ctx.container.interceptOutboundHttps('eve.internal', this.ctx.exports.EveOutbound)
    if (this.env.LITELLM) await this.ctx.container.interceptOutboundHttps('litellm.internal', this.ctx.exports.LiteLlmOutbound)
    if (this.env.GITHUB_REDELIVERY) await this.ctx.container.interceptOutboundHttps(GITHUB_REDELIVERY_HOSTNAME, this.ctx.exports.GitHubRedeliveryOutbound)
    if (this.env.BUSINESS_WORLD) await this.ctx.container.interceptOutboundHttps('world.internal',
      this.ctx.exports.BusinessWorldOutbound({ props: { capability: this.envVars.MIKKA_BUSINESS_WORLD_TOKEN } }))
  }

  async start(...args) {
    await this.configurePrivateHttps()
    return super.start(...args)
  }

  async startAndWaitForPorts(...args) {
    await this.configurePrivateHttps()
    return super.startAndWaitForPorts(...args)
  }
}

export class CredentialIdentityOutbound extends WorkerEntrypoint {
  fetch(request) { return identityRequest(request, this.env.CREDENTIAL_IDENTITY) }
}

export class CredentialBrokerOutbound extends WorkerEntrypoint {
  fetch(request) {
    return brokerRequest(request, forwarded => this.env.CREDENTIAL_BROKER.fetch(forwarded))
  }
}

export class EveOutbound extends WorkerEntrypoint {
  fetch(request) { return eveServiceRequest(request, this.env.EVE_SERVICE) }
}

export class LiteLlmOutbound extends WorkerEntrypoint {
  fetch(request) { return liteLlmRequest(request, this.env.LITELLM) }
}

export class GitHubRedeliveryOutbound extends WorkerEntrypoint {
  fetch(request) { return githubRedeliveryRequest(request, this.env.GITHUB_REDELIVERY) }
}

export class BusinessWorldOutbound extends WorkerEntrypoint {
  fetch(request) { return businessWorldRequest(request, this.env.BUSINESS_WORLD, this.ctx.props.capability) }
}

export class BusinessWorkflowDelivery extends WorkerEntrypoint {
  fetch(request) {
    return businessWorkflowDelivery(request, this.env, forwarded => this.env.BUSINESS_API.getByName('shared-api').fetch(forwarded))
  }
}

// Use the SDK setter so ContainerProxy registers the handler under this class.
BusinessApi.outboundHandlers = { taskMachine }

export default class ApiIngress extends WorkerEntrypoint {
  // Service binding RPC only (not an HTTP method). Check the two immutable
  // Workers' effective databases without asking either Linux container to run.
  async scheduledProofStore(challenge) {
    const runtime = applicationEnvironment(this.env)
    if (!await probeEvePreviewStore(runtime, this.env.MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT, ['MIKKA_DATABASE_URL','DATABASE_URL'], challenge)) return false
    return (await this.env.EVE_SERVICE?.scheduledProofStore(challenge)) === true
  }

  fetch(request) {
    const env = this.env
    if (internalOnlyPath(new URL(request.url).pathname)) return new Response(null, { status: 404 })
    if (env.BUSINESS_WORLD && publicWorkflowDispatch(request.url)) return new Response(null, { status: 404 })
    const forwarded = apiRequest(request, env.PUBLIC_ORIGIN)
    if (!forwarded) return new Response(null, { status: 400, headers: { 'cache-control': 'no-store' } })
    // Reject retired legacy desktop daemons and removed heartbeats at the
    // Worker edge so they never wake the BusinessApi Durable Object / Container.
    const cutoff = legacyDaemonEdgeResponse(forwarded)
    if (cutoff) return cutoff
    // One active request or task never owns shutdown of the shared host.
    return env.BUSINESS_API.getByName('shared-api').fetch(forwarded)
  }

  subscriptionChat(request) {
    return subscriptionChatToApi(request, this.env.PUBLIC_ORIGIN, forwarded => this.env.BUSINESS_API.getByName('shared-api').fetch(forwarded))
  }

  eveProduct(request, scope) {
    const url = new URL(request.url)
    if (request.method !== 'POST' || !['/mikka/api/internal/eve/tools', '/mikka/api/internal/eve/slack-credential'].includes(url.pathname)) return new Response(null, { status: 404 })
    if (typeof scope !== 'string' || scope.length > 2048) return new Response(null, { status: 403 })
    const forwarded = apiRequest(request, this.env.PUBLIC_ORIGIN)
    if (!forwarded) return new Response(null, { status: 400 })
    forwarded.headers.delete('authorization')
    forwarded.headers.delete('cookie')
    forwarded.headers.set('x-mikka-eve-binding-scope', scope)
    return this.env.BUSINESS_API.getByName('shared-api').fetch(forwarded)
  }
}
