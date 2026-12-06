import {
  SUBSCRIPTION_ROUTES,
  subscriptionRouteSchema,
  type SubscriptionRoute,
} from '@mikka/protocol/subscription'

/**
 * Canonical 5-path Mikka subscription route registry (#4074 Slice 3, #2506, #3484).
 *
 * Product directive (Alex, 2026-12-06):
 * - All 5 Mikka subscription paths (`codex_cli`, `claude_code_cli`, `codex_cpa`,
 *   `claude_cpa`, `openai_siwc`) are retained as first-class product routes.
 * - Never remove or block a subscription route on vendor-authorization grounds;
 *   runtime readiness is governed strictly by technical capability, owner-only
 *   credential/run isolation, and explicit feature switches.
 */
export const SUBSCRIPTION_ROUTE_LIST = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const satisfies readonly SubscriptionRoute[]

export const NATIVE_SUBSCRIPTION_ROUTES = [
  'codex_cli',
  'claude_code_cli',
] as const satisfies readonly SubscriptionRoute[]

export const CHAT_SUBSCRIPTION_ROUTES = [
  'codex_cpa',
  'claude_cpa',
] as const satisfies readonly SubscriptionRoute[]

export const HOSTED_MODEL_SUBSCRIPTION_ROUTES = [
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const satisfies readonly SubscriptionRoute[]

export type NativeSubscriptionRoute = (typeof NATIVE_SUBSCRIPTION_ROUTES)[number]
export type ChatSubscriptionRoute = (typeof CHAT_SUBSCRIPTION_ROUTES)[number]
export type HostedModelSubscriptionRoute = (typeof HOSTED_MODEL_SUBSCRIPTION_ROUTES)[number]

export type SubscriptionUpstreamProvider = 'openai' | 'anthropic'
export type SubscriptionConnectionProvider = 'codex' | 'claude'
export type SubscriptionQuotaVendor = 'codex' | 'claude_code'
export type SubscriptionExecutionKind = 'native' | 'model'
export type SubscriptionTransportKind = 'cli_native' | 'cpa_plain' | 'siwc_oauth'
export type SubscriptionNativeHarness = 'codex' | 'claude_code'
export type SubscriptionIsolationBoundary = 'verified_runtime' | 'credential_broker'
export type SubscriptionFlagBucket = 'native' | 'chat' | 'siwc'

export interface SubscriptionRouteDescriptor {
  readonly route: SubscriptionRoute
  /** Canonical upstream provider matching `@mikka/protocol/subscription`. */
  readonly provider: SubscriptionUpstreamProvider
  /** Mikka `byos_connections.provider` value. */
  readonly connectionProvider: SubscriptionConnectionProvider
  /** Quota snapshot vendor matching `subscriptionQuotaVendor`. */
  readonly quotaVendor: SubscriptionQuotaVendor
  /** Execution surface matching `@mikka/protocol/subscription`. */
  readonly execution: SubscriptionExecutionKind
  /** Transport mechanism used by the subscription worker / runtime. */
  readonly transportKind: SubscriptionTransportKind
  /** Native CLI harness for native routes, or null for hosted model routes. */
  readonly nativeHarness: SubscriptionNativeHarness | null
  /** Required runtime isolation boundary for credential custody. */
  readonly requiredIsolation: SubscriptionIsolationBoundary
  /** Billing guarantee: subscriptions never silently fall back to paid API billing. */
  readonly billing: 'subscription_only'
  /** Feature-switch bucket used by `lib/subscription-routes.ts`. */
  readonly flagBucket: SubscriptionFlagBucket
  /** Allowed native broker request paths (empty for hosted model routes). */
  readonly allowedNativeBrokerPaths: readonly string[]
  /** Product retention invariant: all 5 routes are preserved (2026-12-06). */
  readonly retained: true
  /** Credential isolation invariant: a subscription serves its owner's runs only (2026-11-17). */
  readonly ownerOnlyIsolation: true
}

const CODEX_NATIVE_BROKER_PATHS = Object.freeze(['/responses'] as const)
const CLAUDE_NATIVE_BROKER_PATHS = Object.freeze([
  '/v1/messages',
  '/v1/messages?beta=true',
  '/v1/messages/count_tokens',
] as const)
const EMPTY_BROKER_PATHS = Object.freeze([] as const)

const PROVIDER_BINDING_META: Readonly<
  Record<
    SubscriptionUpstreamProvider,
    {
      readonly connectionProvider: SubscriptionConnectionProvider
      readonly quotaVendor: SubscriptionQuotaVendor
    }
  >
> = Object.freeze({
  openai: Object.freeze({ connectionProvider: 'codex', quotaVendor: 'codex' }),
  anthropic: Object.freeze({ connectionProvider: 'claude', quotaVendor: 'claude_code' }),
})

function defineRoute(
  route: SubscriptionRoute,
  provider: SubscriptionUpstreamProvider,
  execution: SubscriptionExecutionKind,
  transportKind: SubscriptionTransportKind,
  flagBucket: SubscriptionFlagBucket,
  nativeHarness: SubscriptionNativeHarness | null,
  allowedNativeBrokerPaths: readonly string[],
): SubscriptionRouteDescriptor {
  const { connectionProvider, quotaVendor } = PROVIDER_BINDING_META[provider]
  return Object.freeze({
    route,
    provider,
    connectionProvider,
    quotaVendor,
    execution,
    transportKind,
    nativeHarness,
    requiredIsolation: execution === 'native' ? 'verified_runtime' : 'credential_broker',
    billing: 'subscription_only',
    flagBucket,
    allowedNativeBrokerPaths,
    retained: true,
    ownerOnlyIsolation: true,
  })
}

export const SUBSCRIPTION_ROUTE_REGISTRY: Readonly<
  Record<SubscriptionRoute, SubscriptionRouteDescriptor>
> = Object.freeze({
  codex_cli: defineRoute('codex_cli', 'openai', 'native', 'cli_native', 'native', 'codex', CODEX_NATIVE_BROKER_PATHS),
  claude_code_cli: defineRoute('claude_code_cli', 'anthropic', 'native', 'cli_native', 'native', 'claude_code', CLAUDE_NATIVE_BROKER_PATHS),
  codex_cpa: defineRoute('codex_cpa', 'openai', 'model', 'cpa_plain', 'chat', null, EMPTY_BROKER_PATHS),
  claude_cpa: defineRoute('claude_cpa', 'anthropic', 'model', 'cpa_plain', 'chat', null, EMPTY_BROKER_PATHS),
  openai_siwc: defineRoute('openai_siwc', 'openai', 'model', 'siwc_oauth', 'siwc', null, EMPTY_BROKER_PATHS),
})

const ROUTE_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_ROUTE_LIST)
const NATIVE_ROUTE_SET: ReadonlySet<string> = new Set(NATIVE_SUBSCRIPTION_ROUTES)
const CHAT_ROUTE_SET: ReadonlySet<string> = new Set(CHAT_SUBSCRIPTION_ROUTES)
const HOSTED_MODEL_ROUTE_SET: ReadonlySet<string> = new Set(HOSTED_MODEL_SUBSCRIPTION_ROUTES)

export function isSubscriptionRoute(value: string): value is SubscriptionRoute {
  return ROUTE_SET.has(value)
}

export function isNativeSubscriptionRoute(value: string): value is NativeSubscriptionRoute {
  return NATIVE_ROUTE_SET.has(value)
}

export function isChatSubscriptionRoute(value: string): value is ChatSubscriptionRoute {
  return CHAT_ROUTE_SET.has(value)
}

export function isHostedModelSubscriptionRoute(
  value: string,
): value is HostedModelSubscriptionRoute {
  return HOSTED_MODEL_ROUTE_SET.has(value)
}

/** Returns the canonical descriptor for a known subscription route. */
export function getSubscriptionRouteDescriptor(
  route: SubscriptionRoute,
): SubscriptionRouteDescriptor {
  return SUBSCRIPTION_ROUTE_REGISTRY[route]
}

const NATIVE_ROUTE_BY_HARNESS: Readonly<Record<string, NativeSubscriptionRoute>> = Object.freeze({
  codex: 'codex_cli',
  claude_code: 'claude_code_cli',
})

const CHAT_ROUTE_BY_CONNECTION_PROVIDER: Readonly<
  Record<SubscriptionConnectionProvider, ChatSubscriptionRoute>
> = Object.freeze({
  codex: 'codex_cpa',
  claude: 'claude_cpa',
})

/** Maps a native CLI harness (`codex` | `claude_code`) to its canonical subscription route, or null. */
export function nativeRouteForHarness(harness: string): NativeSubscriptionRoute | null {
  return Object.hasOwn(NATIVE_ROUTE_BY_HARNESS, harness)
    ? NATIVE_ROUTE_BY_HARNESS[harness]
    : null
}

/** Maps a `byos_connections.provider` (`codex` | `claude`) to its canonical hosted chat route. */
export function chatRouteForConnectionProvider(
  provider: SubscriptionConnectionProvider,
): ChatSubscriptionRoute {
  return CHAT_ROUTE_BY_CONNECTION_PROVIDER[provider]
}

/** Maps any subscription route to its `byos_connections.provider` (`codex` | `claude`). */
export function connectionProviderForRoute(
  route: SubscriptionRoute,
): SubscriptionConnectionProvider {
  return SUBSCRIPTION_ROUTE_REGISTRY[route].connectionProvider
}

/** Maps any subscription route to its upstream provider (`openai` | `anthropic`). */
export function upstreamProviderForRoute(route: SubscriptionRoute): SubscriptionUpstreamProvider {
  return SUBSCRIPTION_ROUTE_REGISTRY[route].provider
}

/** Returns true when a native broker HTTP path is allowlisted for the given subscription route. */
export function nativeBrokerPathAllowed(route: SubscriptionRoute, path: string): boolean {
  return SUBSCRIPTION_ROUTE_REGISTRY[route].allowedNativeBrokerPaths.includes(path)
}

/**
 * Verifies 1:1 parity between `SUBSCRIPTION_ROUTE_REGISTRY` and `@mikka/protocol/subscription`
 * (`subscriptionRouteSchema` and `SUBSCRIPTION_ROUTES`), guaranteeing all 5 routes remain
 * registered and retained without drift.
 */
export function assertSubscriptionRegistryIntegrity(): void {
  const protocolRoutes = [...subscriptionRouteSchema.options]
  if (protocolRoutes.length !== SUBSCRIPTION_ROUTE_LIST.length) {
    throw new Error(
      `Subscription registry count mismatch: expected ${protocolRoutes.length}, got ${SUBSCRIPTION_ROUTE_LIST.length}`,
    )
  }
  for (const route of protocolRoutes) {
    const descriptor = SUBSCRIPTION_ROUTE_REGISTRY[route]
    const protocolEntry = SUBSCRIPTION_ROUTES[route]
    if (!descriptor) {
      throw new Error(`Missing subscription registry descriptor for route: ${route}`)
    }
    if (descriptor.retained !== true) {
      throw new Error(`Subscription route must remain retained: ${route}`)
    }
    if (descriptor.provider !== protocolEntry.provider) {
      throw new Error(
        `Provider mismatch for ${route}: registry=${descriptor.provider}, protocol=${protocolEntry.provider}`,
      )
    }
    if (descriptor.execution !== protocolEntry.execution) {
      throw new Error(
        `Execution mismatch for ${route}: registry=${descriptor.execution}, protocol=${protocolEntry.execution}`,
      )
    }
  }
}
