import { z } from 'zod'
import { billingManagementResponse } from '@/lib/billing/management-http'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { usageMonth } from '@/lib/usage/month'

type Params = { workspaceId: string }

const billingViewSchema = z.enum([
  'project-budget-labels',
  'thread-budget-labels',
  'run-budget-labels',
])

const billingMutationBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('budget'), workspaceId: z.uuid(), budget: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ action: z.literal('account'), workspaceId: z.uuid().nullable() }).strict(),
  z.object({ action: z.literal('recharge'), policy: z.record(z.string(), z.unknown()), accountWorkspaceId: z.uuid() }).strict(),
  z.object({ action: z.literal('overage'), policy: z.record(z.string(), z.unknown()), accountWorkspaceId: z.uuid() }).strict(),
  z.object({ action: z.literal('checkout'), accountWorkspaceId: z.uuid(), priceId: z.string().regex(/^price_[A-Za-z0-9_]+$/).optional() }).strict(),
  z.object({ action: z.literal('portal'), accountWorkspaceId: z.uuid() }).strict(),
  z.object({ action: z.literal('topup'), amount: z.number().finite().positive(), locale: z.enum(['en', 'zh-CN']), accountWorkspaceId: z.uuid() }).strict(),
])

type BillingMutationBody = z.infer<typeof billingMutationBodySchema>

export const GET = defineRoute<'session', 'pat-scoped', Params>(
  {
    route: '/api/workspaces/[workspaceId]/billing',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    freshSession: true,
    workspaceId: ({ params }) => params.workspaceId,
  },
  async ({ request, params, session, requestId }) => {
    const query = new URL(request.url).searchParams
    for (const key of ['view', 'budgetWorkspace', 'usageMember', 'month'] as const) {
      if (query.getAll(key).length > 1) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key })
      }
    }

    const view = query.get('view')
    if (view !== null) {
      if (!billingViewSchema.safeParse(view).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'view' })
      }
      const budgetWorkspace = query.get('budgetWorkspace')
      if (!budgetWorkspace || !z.uuid().safeParse(budgetWorkspace).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'budgetWorkspace' })
      }
    } else {
      const budgetWorkspace = query.get('budgetWorkspace')
      if (budgetWorkspace !== null && !z.uuid().safeParse(budgetWorkspace).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'budgetWorkspace' })
      }
      const usageMember = query.get('usageMember')
      if (usageMember !== null && !z.string().min(1).max(256).safeParse(usageMember).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'usageMember' })
      }
      const month = query.get('month')
      if (month !== null && !usageMonth.safeParse(month).success) {
        return routeJson({ error: 'validationGeneric' }, 400)
      }
    }

    return billingManagementResponse(request, { kind: 'workspace', id: params.workspaceId }, session)
  },
)

export const POST = defineRoute<'session', 'pat-scoped', Params, unknown, BillingMutationBody>(
  {
    route: '/api/workspaces/[workspaceId]/billing',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    freshSession: true,
    maxBodyBytes: 16_384,
    bodySchema: billingMutationBodySchema,
    workspaceId: ({ params }) => params.workspaceId,
  },
  async ({ request, params, session, body }) => {
    const headers = new Headers(request.headers)
    headers.delete('content-length')
    const forwarded = new Request(request.url, {
      method: request.method,
      headers,
      body: JSON.stringify(body),
    })
    return billingManagementResponse(forwarded, { kind: 'workspace', id: params.workspaceId }, session)
  },
)


