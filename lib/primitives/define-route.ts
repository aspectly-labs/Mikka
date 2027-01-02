import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { withFreshSession } from '@/lib/fresh-session'
import * as requestLog from '@/lib/request-log'
import { WorkspaceError } from '@/lib/workspace-error'
import type { MikkaErrorContract } from './error-contract'
import {
  authenticateRoute,
  checkRouteOrigin,
  defaultDependencies,
  guardCustomResponse,
  resolveRouteWorkspace,
  ROUTE_AUTH_MODES,
  ROUTE_IDEMPOTENCY_POLICIES,
  ROUTE_ORIGIN_POLICIES,
  ROUTE_WORKSPACE_POLICIES,
  selectRouteWorkspace,
  type AnyRouteSpec,
  type RouteAuthMode,
  type RouteContext,
  type RouteGuardDependencies,
  type RouteHandler,
  type RouteHandlerParams,
  type RouteIdempotencyPolicy,
  type RouteSpec,
  type RouteWorkspacePolicy,
  type SessionQuery,
  type WebhookVerifyResult,
} from './route/auth'
import { parseRouteBody, readBoundedBodyBytes, workspaceErrorResponse } from './route/body'
import {
  attachStripeResponseHeaders,
  buildRouteError,
  hasHeaderControlChars,
  IDEMPOTENCY_KEY_PATTERN,
  NO_STORE_PRIVATE_HEADERS,
  NO_STORE_PUBLIC_HEADERS,
  parseIsoCalendarSunsetDate,
  resolveRequestId,
  routeJson,
  type RouteErrorOptions,
  type StripeHeaderConfig,
} from './route/headers'

export {
  NO_STORE_PRIVATE_HEADERS,
  NO_STORE_PUBLIC_HEADERS,
  readBoundedBodyBytes,
  routeJson,
}
/**
 * Converts a `WorkspaceError` into a canonical 403/409 JSON response without echoing untrusted error text.
 * @public
 */
export { workspaceErrorResponse }
export type { RouteContext, RouteGuardDependencies, WebhookVerifyResult }

export const REQUEST_ID_HEADER = 'X-Request-Id' as const
export const API_VERSION_HEADER = 'X-Mikka-Api-Version' as const
export const API_FLOOR_HEADER = 'X-Mikka-Api-Floor' as const
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key' as const
export const DEFAULT_MAX_BODY_BYTES = 262_144

const SESSION_AUTH_SET = new Set<string>(['session', 'human-session-only'])
const AUTH_MODE_SET = new Set<string>(ROUTE_AUTH_MODES)
const ORIGIN_POLICY_SET = new Set<string>(ROUTE_ORIGIN_POLICIES)
const WORKSPACE_POLICY_SET = new Set<string>(ROUTE_WORKSPACE_POLICIES)
const IDEMPOTENCY_POLICY_SET = new Set<string>(ROUTE_IDEMPOTENCY_POLICIES)

const VALIDATION_ERROR_CONTRACT: MikkaErrorContract = {
  code: 'VALIDATION_ERROR',
  category: 'validation',
  httpStatus: 400,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const PAYLOAD_TOO_LARGE_CONTRACT: MikkaErrorContract = {
  code: 'MESSAGE_TOO_LONG',
  category: 'validation',
  httpStatus: 413,
  retryable: false,
  primaryAction: { kind: 'none' },
}

function generateRequestId(): string {
  return `req_${globalThis.crypto.randomUUID()}`
}

const STRIPE_HEADER_CONFIG: StripeHeaderConfig = {
  requestIdHeader: REQUEST_ID_HEADER,
  apiVersionHeader: API_VERSION_HEADER,
  apiFloorHeader: API_FLOOR_HEADER,
  idempotencyKeyHeader: IDEMPOTENCY_KEY_HEADER,
  apiVersion: String(HOSTED_API_VERSION),
  apiFloor: String(HOSTED_API_FLOOR),
  generateRequestId,
}

const resolveRouteRequestId = (request: Request): string => resolveRequestId(request, STRIPE_HEADER_CONFIG)

/**
 * Canonical Stripe-style single-CTA error envelope backed by `MikkaErrorContract`.
 * Validates both `contract` and `requestId` fail-closed and attaches
 * `NO_STORE_PRIVATE_HEADERS`, `X-Request-Id`, and API version/floor headers.
 */
export function routeError(
  contract: MikkaErrorContract,
  options: RouteErrorOptions = {},
): Response {
  return buildRouteError(contract, options, STRIPE_HEADER_CONFIG)
}

function validateSpec(spec: AnyRouteSpec<RouteHandlerParams, unknown, unknown>): void {
  if (!AUTH_MODE_SET.has(spec.auth)) {
    throw new TypeError(`defineRoute: invalid auth mode "${String(spec.auth)}"`)
  }
  if (!ORIGIN_POLICY_SET.has(spec.origin)) {
    throw new TypeError(`defineRoute: invalid origin policy "${String(spec.origin)}"`)
  }
  if (!WORKSPACE_POLICY_SET.has(spec.workspace)) {
    throw new TypeError(`defineRoute: invalid workspace policy "${String(spec.workspace)}"`)
  }
  if (!SESSION_AUTH_SET.has(spec.auth) && spec.workspace !== 'none') {
    throw new TypeError(
      `defineRoute: auth "${spec.auth}" requires workspace "none" (got "${spec.workspace}")`,
    )
  }
  if (spec.auth === 'webhook-signature' && typeof spec.verifyWebhook !== 'function') {
    throw new TypeError('defineRoute: auth "webhook-signature" requires a verifyWebhook function')
  }
  if (spec.idempotency !== undefined && (typeof spec.idempotency !== 'string' || !IDEMPOTENCY_POLICY_SET.has(spec.idempotency))) {
    throw new TypeError(`defineRoute: invalid idempotency policy "${String(spec.idempotency)}"`)
  }
  if (spec.maxBodyBytes !== undefined && (typeof spec.maxBodyBytes !== 'number' || !Number.isSafeInteger(spec.maxBodyBytes) || spec.maxBodyBytes <= 0)) {
    throw new TypeError(`defineRoute: maxBodyBytes must be a positive safe integer (got "${String(spec.maxBodyBytes)}")`)
  }
  if (
    spec.bodySchema !== undefined
    && (typeof spec.bodySchema !== 'object' || spec.bodySchema === null || typeof (spec.bodySchema as { safeParse?: unknown }).safeParse !== 'function')
  ) {
    throw new TypeError('defineRoute: bodySchema must be a Zod schema exposing safeParse()')
  }
  if (spec.deprecated !== undefined) {
    const dep = spec.deprecated as { id?: unknown; sunset?: unknown } | null
    if (
      typeof dep !== 'object'
      || dep === null
      || typeof dep.id !== 'string'
      || dep.id.trim().length === 0
      || hasHeaderControlChars(dep.id)
      || typeof dep.sunset !== 'string'
      || parseIsoCalendarSunsetDate(dep.sunset) === null
    ) {
      throw new TypeError('defineRoute: deprecated must specify a valid non-empty id and YYYY-MM-DD calendar sunset date')
    }
  }
}

function createRouteExecutor<
  Auth extends RouteAuthMode,
  Workspace extends RouteWorkspacePolicy,
  P extends RouteHandlerParams,
  TWebhook,
  TBody,
  Idempotency extends RouteIdempotencyPolicy | undefined,
>(
  spec: RouteSpec<Auth, Workspace, P, TWebhook, TBody, Idempotency>,
  handler: (ctx: RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>) => Promise<Response> | Response,
  sessionQuery: SessionQuery | undefined,
  deps: RouteGuardDependencies,
): RouteHandler<P> {
  return async (request, context) => {
    const requestId = requestLog.currentRequestId() ?? resolveRouteRequestId(request)
    let idempotencyKey: string | undefined

    const run = async (): Promise<Response> => {
      // 1. Origin / CSRF boundary (fail fast before any session or database I/O).
      const originDenied = checkRouteOrigin(request, spec, deps)
      if (originDenied) return originDenied

      // 2. Authentication boundary.
      const authSpec = spec as AnyRouteSpec<RouteHandlerParams, TWebhook>
      let auth = await authenticateRoute(request, requestId, authSpec, sessionQuery, deps)
      if (auth instanceof Response) return auth

      // 3. Validate workspace selectors and fence PATs before reading any body.
      // Any WorkspaceError thrown during workspace resolution or inside the handler
      // becomes a canonical 403/409 JSON payload rather than an unhandled 500.
      try {
        const params = (context?.params ? await context.params : {}) as P
        const selection = selectRouteWorkspace(request, params, spec, auth.session)
        const freshUpload = spec.freshSession && (spec.bodySchema !== undefined || spec.maxBodyBytes !== undefined)
        const initial = freshUpload ? null : await resolveRouteWorkspace(selection, spec, auth.session, deps.loadWorkspaceContext)
        if (initial instanceof Response) return initial

        // 4. First-class Idempotency-Key validation (when declared on route spec).
        if (spec.idempotency) {
          const rawKey = request.headers.get(IDEMPOTENCY_KEY_HEADER)
          const valid = rawKey === null
            ? spec.idempotency !== 'required'
            : rawKey.trim().length > 0 && IDEMPOTENCY_KEY_PATTERN.test(rawKey)
          if (!valid) return routeError(VALIDATION_ERROR_CONTRACT, { requestId, param: IDEMPOTENCY_KEY_HEADER })
          idempotencyKey = rawKey ?? undefined
        }

        // 5. Declarative raw byte limit and optional Zod body schema validation.
        const parsedBody = await parseRouteBody(request, spec, {
          defaultMaxBodyBytes: DEFAULT_MAX_BODY_BYTES,
          onError: (reason, param) => routeError(
            reason === 'too_large' ? PAYLOAD_TOO_LARGE_CONTRACT : VALIDATION_ERROR_CONTRACT,
            { requestId, param },
          ),
        })
        if (parsedBody instanceof Response) return parsedBody

        // 6. An upload can outlive a session or membership. Resolve membership only once, after the stream.
        if (freshUpload && auth.session && request.bodyUsed) {
          auth = await authenticateRoute(request, requestId, authSpec, { disableCookieCache: true, disableRefresh: true }, deps, auth.session)
          if (auth instanceof Response) return auth
        }
        const ws = initial ?? await resolveRouteWorkspace(selection, spec, auth.session, deps.loadWorkspaceContext)
        if (ws instanceof Response) return ws

        return await handler({
          ...ws,
          request: parsedBody.request,
          params,
          requestId,
          idempotencyKey,
          body: parsedBody.body,
          session: auth.session,
          sessionHeaders: auth.sessionHeaders,
          user: auth.session?.user ?? null,
          webhook: auth.webhook,
        } as RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>)
      } catch (error) {
        if (error instanceof WorkspaceError) {
          return guardCustomResponse(
            spec.onWorkspaceError?.(error),
            status => status === 403 || status === 404 || status === 409,
            () => workspaceErrorResponse(error),
          )
        }
        throw error
      }
    }

    const response = await run()
    return attachStripeResponseHeaders(response, STRIPE_HEADER_CONFIG, { requestId, idempotencyKey, deprecated: spec.deprecated })
  }
}

/**
 * Creates a `defineRoute` factory bound to custom dependencies (for deterministic unit tests).
 * Production routes should import `defineRoute` directly.
 */
export function createRouteGuard(deps: Partial<RouteGuardDependencies> = {}) {
  const resolvedDeps = { ...defaultDependencies, ...deps }

  return function defineRoute<
    Auth extends RouteAuthMode,
    Workspace extends RouteWorkspacePolicy,
    P extends RouteHandlerParams = Record<string, string>,
    TWebhook = unknown,
    TBody = undefined,
    Idempotency extends RouteIdempotencyPolicy | undefined = undefined,
  >(
    spec: RouteSpec<Auth, Workspace, P, TWebhook, TBody, Idempotency>,
    handler: (ctx: RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>) => Promise<Response> | Response,
  ): RouteHandler<P> {
    validateSpec(spec as AnyRouteSpec)
    const sessionQuery = spec.freshSession || spec.disableRefresh
      ? {
        ...(spec.freshSession ? { disableCookieCache: true } : {}),
        ...(spec.disableRefresh ? { disableRefresh: true } : {}),
      }
      : undefined

    const execute = createRouteExecutor(spec, handler, sessionQuery, resolvedDeps)
    const withFreshness: RouteHandler<P> = spec.freshSession
      ? (request, context) => withFreshSession(() => execute(request, context))
      : execute

    return spec.route
      ? requestLog.withRequestLog(spec.route, withFreshness, undefined, { resolveRequestId: resolveRouteRequestId })
      : withFreshness
  }
}

/**
 * Declarative API route guard factory.
 *
 * Every guarded route must explicitly declare `auth`, `origin`, and `workspace`.
 * Handles origin checks (including `mikka://` native mobile clients), session/PAT/cron/webhook
 * authentication, PAT workspace fencing, workspace membership/admin resolution, canonical
 * `WorkspaceError` -> 403/409 JSON conversion, and Stripe backend contracts (`X-Request-Id`,
 * `X-Mikka-Api-Version`/`X-Mikka-Api-Floor`, `Idempotency-Key`, `bodySchema` + `maxBodyBytes`,
 * and `routeError` single-CTA envelopes).
 */
export const defineRoute = createRouteGuard()
