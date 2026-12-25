import type { ApiSession } from '@/lib/api-auth'
import * as requestLog from '@/lib/request-log'
import { WorkspaceError } from '@/lib/workspace-error'
import type {
  RouteAuthMode,
  RouteContext,
  RouteGuardDependencies,
  RouteHandlerContext,
  RouteHandlerParams,
  RouteSpec,
  RouteWorkspacePolicy,
} from './define-route'
import type { MikkaErrorContract } from './error-contract'
import {
  authenticateRouteRequest,
  enforceOriginPolicy,
  resolveRouteWorkspace,
  routeWorkspaceErrorResponse,
} from './define-route-guard'
import {
  attachStripeResponseHeaders,
  enforceStripeBodyGuards,
  parseIdempotencyKeyHeader,
} from './define-route-http'

type ExecuteGuardedRouteInput<
  Auth extends RouteAuthMode,
  Workspace extends RouteWorkspacePolicy,
  P extends RouteHandlerParams,
  TWebhook,
  TBody,
  Idempotency extends 'required' | 'optional' | undefined,
> = {
  request: Request
  context: RouteHandlerContext<P> | undefined
  spec: RouteSpec<Auth, Workspace, P, TWebhook, TBody, Idempotency>
  handler: (ctx: RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>) => Promise<Response> | Response
  deps: Partial<RouteGuardDependencies>
  resolved: Pick<RouteGuardDependencies, 'getSession' | 'mobileUser' | 'cronUnauthorized' | 'loadWorkspaceContext' | 'noteLogUser'>
  defaultDesktopSameOrigin: RouteGuardDependencies['desktopSameOrigin']
  sessionQuery: { disableCookieCache?: boolean; disableRefresh?: boolean } | undefined
  helpers: {
    resolveRequestId: (request?: Request) => string
    extractTokenWorkspaceId: (session: ApiSession | null | undefined) => string | undefined
    isPatSession: (session: ApiSession | null | undefined) => boolean
    routeJson: (body: unknown, status?: number, headers?: HeadersInit) => Response
    routeError: (contract: MikkaErrorContract, options?: { requestId?: string; param?: string }) => Response
    workspaceErrorResponse: (error: WorkspaceError) => Response
    noStorePublicHeaders: HeadersInit
    defaultMaxBodyBytes: number
    idempotencyKeyHeader: string
    stripeHeaderNames: {
      requestIdHeader: string
      apiVersionHeader: string
      apiFloorHeader: string
      idempotencyKeyHeader: string
    }
    validationErrorContract: MikkaErrorContract
    payloadTooLargeContract: MikkaErrorContract
  }
}

export async function executeGuardedRoute<
  Auth extends RouteAuthMode,
  Workspace extends RouteWorkspacePolicy,
  P extends RouteHandlerParams,
  TWebhook,
  TBody,
  Idempotency extends 'required' | 'optional' | undefined,
>(input: ExecuteGuardedRouteInput<Auth, Workspace, P, TWebhook, TBody, Idempotency>): Promise<Response> {
  const { request, context, spec, handler, deps, resolved, sessionQuery, helpers } = input
  const requestId = (typeof requestLog.currentRequestId === 'function' ? requestLog.currentRequestId() : undefined)
    ?? helpers.resolveRequestId(request)
  let idempotencyKey: string | undefined

  const finish = (response: Response) => attachStripeResponseHeaders(response, {
    requestId,
    idempotencyKey,
    deprecated: spec.deprecated,
    headers: helpers.stripeHeaderNames,
  })

  const originRefusal = await enforceOriginPolicy({
    request,
    spec,
    deps,
    defaultDesktopSameOrigin: input.defaultDesktopSameOrigin,
    routeJson: helpers.routeJson,
  })
  if (originRefusal) return finish(originRefusal)

  const authResult = await authenticateRouteRequest({
    request,
    spec,
    sessionQuery,
    getSession: resolved.getSession,
    mobileUser: resolved.mobileUser,
    checkCronUnauthorized: resolved.cronUnauthorized,
    logUser: resolved.noteLogUser,
    isPatSession: helpers.isPatSession,
    routeJson: helpers.routeJson,
    noStorePublicHeaders: helpers.noStorePublicHeaders,
  })
  if (!authResult.ok) return finish(authResult.response)

  try {
    const params = (context?.params ? await context.params : {}) as P
    const tokenWorkspaceId = helpers.extractTokenWorkspaceId(authResult.session)
    const normalizedTokenWorkspaceId = tokenWorkspaceId?.toLowerCase()
    const assertWorkspaceAllowed = (workspaceId: string): void => {
      if (normalizedTokenWorkspaceId && normalizedTokenWorkspaceId !== workspaceId.toLowerCase()) {
        throw new WorkspaceError('workspaceAccessDenied')
      }
    }
    const workspaceResult = await resolveRouteWorkspace({
      request,
      params,
      session: authResult.session,
      normalizedTokenWorkspaceId,
      spec,
      loadWorkspace: resolved.loadWorkspaceContext,
      routeJson: helpers.routeJson,
    })
    if (!workspaceResult.ok) return finish(workspaceResult.response)

    if (spec.idempotency) {
      const parsedKey = parseIdempotencyKeyHeader(request.headers.get(helpers.idempotencyKeyHeader))
      if (!parsedKey.ok || (spec.idempotency === 'required' && parsedKey.value === undefined)) {
        return finish(helpers.routeError(helpers.validationErrorContract, { requestId, param: helpers.idempotencyKeyHeader }))
      }
      idempotencyKey = parsedKey.value
    }

    const bodyResult = await enforceStripeBodyGuards({
      request,
      requestId,
      bodySchema: spec.bodySchema,
      maxBodyBytes: spec.maxBodyBytes,
      defaultMaxBodyBytes: helpers.defaultMaxBodyBytes,
      routeError: helpers.routeError,
      validationErrorContract: helpers.validationErrorContract,
      payloadTooLargeContract: helpers.payloadTooLargeContract,
    })
    if (!bodyResult.ok) return finish(bodyResult.response)

    const routeCtx = {
      request: bodyResult.request,
      params,
      requestId,
      idempotencyKey,
      body: bodyResult.body,
      session: authResult.session,
      user: authResult.session?.user ?? null,
      tokenWorkspaceId,
      requestedWorkspaceId: workspaceResult.requestedWorkspaceId,
      workspace: workspaceResult.workspace,
      assertWorkspaceAllowed,
      webhook: authResult.webhookPayload,
    } as RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>

    return finish(await handler(routeCtx))
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return finish(routeWorkspaceErrorResponse(spec, error, helpers.workspaceErrorResponse))
    }
    throw error
  }
}
