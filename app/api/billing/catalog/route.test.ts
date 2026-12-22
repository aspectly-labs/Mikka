import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { BillingCatalogError, billingCatalogViewSchema, DEFAULT_CREDIT_CONVERSION, deriveMachineSkuCatalog,
  fetchBillingCatalog, formatCatalogCurrency, formatCreditRateParams } from '@/lib/billing/catalog-client'
import { projectStripeTopUpCatalog, resolveStripeTopUpPrice, resolveStripeTopUpPrices } from '@/lib/billing/top-up-catalog'
import { stripeConfig } from '@/lib/billing/stripe'
import { WorkspaceError } from '@/lib/workspace-error'

const WORKSPACE_A = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_B = '22222222-2222-4222-8222-222222222222'
const FOREIGN_WORKSPACE = '33333333-3333-4333-8333-333333333333'

let currentUser: { id: string; name: string; email: string } | null = {
  id: 'user-1',
  name: 'Catalog Tester',
  email: 'tester@example.invalid',
}
let currentTokenWorkspaceId: string | undefined
const resolvedWorkspaceCalls: Array<string | null | undefined> = []
const topUpProduct = 'prod_catalog_fixture'
const topUpPrice = 'price_catalog_fixture'
const topUpConfig = stripeConfig({
  MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_catalog_fixture',
  STRIPE_POINTS_PRODUCT_ID: topUpProduct, STRIPE_WEBHOOK_SECRET: 'whsec_catalog_fixture',
})
const stripePriceList: typeof fetch = async (input, init) => {
  assert.equal(new URL(String(input)).pathname, '/v1/prices')
  assert.equal(init?.method ?? 'GET', 'GET')
  return Response.json({ object: 'list', has_more: false, data: [{
    id: topUpPrice, object: 'price', active: true, livemode: false, type: 'one_time', recurring: null,
    currency: 'usd', billing_scheme: 'per_unit', unit_amount: 735, unit_amount_decimal: '735',
    custom_unit_amount: null, tax_behavior: 'unspecified', currency_options: null, tiers_mode: null, transform_quantity: null,
    product: { id: topUpProduct, object: 'product', active: true, livemode: false, tax_code: 'txcd_10105002' },
  }] })
}

let routeModule: typeof import('./route')

before(async () => {
  mock.module('@/lib/api-auth', {
    namedExports: {
      auth: {
        api: {
          getSession: async () => (
            currentUser
              ? {
                  user: currentUser,
                  session: { id: 'session-catalog-test' },
                  ...(currentTokenWorkspaceId ? { tokenWorkspaceId: currentTokenWorkspaceId } : {}),
                }
              : null
          ),
        },
      },
    },
  })

  mock.module('@/lib/workspace-access', {
    namedExports: {
      WorkspaceError,
      loadWorkspaceContext: async (requestedId?: string) => {
        if (requestedId === FOREIGN_WORKSPACE) {
          throw new WorkspaceError('workspaceAccessDenied')
        }
        const id = requestedId ?? currentTokenWorkspaceId ?? WORKSPACE_A
        return {
          workspace: { id, name: 'Test Workspace', kind: 'team' as const },
          choices: [
            { id: WORKSPACE_A, name: 'Workspace A', kind: 'team' as const },
            { id: WORKSPACE_B, name: 'Workspace B', kind: 'team' as const },
          ],
          currentUserId: currentUser?.id ?? 'user-1',
          role: 'admin' as const,
          currentUser: { name: 'Catalog Tester', email: 'tester@example.invalid', image: null },
        }
      },
    },
  })

  mock.module('@/lib/billing/catalog', {
    namedExports: {
      resolveBillingCatalog: async (options: { workspaceId?: string | null; includeTopUpPrices?: boolean } = {}) => {
        resolvedWorkspaceCalls.push(options.workspaceId)
        const { topUpPrices, topUpAmountsUsd } = projectStripeTopUpCatalog(
          await resolveStripeTopUpPrices(options.workspaceId === WORKSPACE_A ? topUpConfig : null, stripePriceList),
        )
        return {
          currency: 'usd',
          configured: true,
          plans: [{
            id: 'pro',
            plan: 'pro' as const,
            name: 'Pro',
            stripePriceId: 'price_resource_pro',
            amountCents: 2000,
            currency: 'usd',
            interval: 'month' as const,
            includedCreditCents: 2000,
            includedPoints: 2000,
            seatModel: 'per_workspace' as const,
            active: true,
          }],
          creditConversion: { ...DEFAULT_CREDIT_CONVERSION, topUpAmountsUsd },
          ...(options.includeTopUpPrices ? { topUpPrices } : {}),
          machineSkus: deriveMachineSkuCatalog(),
          activeOffer: options.workspaceId === WORKSPACE_A
            ? {
                id: 'intro-week-1',
                kind: 'intro_period' as const,
                planId: 'pro',
                introAmountCents: 100,
                introInterval: 'week' as const,
                regularAmountCents: 2000,
                regularInterval: 'month' as const,
                introCreditCents: 500,
                endsAt: '2026-12-01T00:00:00Z',
              }
            : null,
          fetchedAt: '2026-11-15T12:00:00.000Z',
        }
      },
    },
  })

  routeModule = await import('./route')
})

test('GET /api/billing/catalog refuses unauthenticated callers with 401 and private no-store', async () => {
  const prior = currentUser
  currentUser = null
  resolvedWorkspaceCalls.length = 0
  try {
    const response = await routeModule.GET(new Request('https://mikka.example/api/billing/catalog'))
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: 'authRequired' })
    assert.equal(resolvedWorkspaceCalls.length, 0)
  } finally {
    currentUser = prior
  }
})

test('GET /api/billing/catalog returns validated catalog for default and explicit workspaces with Cache-Control: private, no-store', async () => {
  resolvedWorkspaceCalls.length = 0
  const defaultRes = await routeModule.GET(new Request('https://mikka.example/api/billing/catalog'))
  assert.equal(defaultRes.status, 200)
  assert.equal(defaultRes.headers.get('cache-control'), 'private, no-store')
  const defaultBody = billingCatalogViewSchema.omit({ topUpPrices: true }).parse(await defaultRes.json())
  assert.equal(defaultBody.configured, true)
  assert.equal(defaultBody.plans.length, 1)
  assert.equal(defaultBody.activeOffer?.id, 'intro-week-1')
  assert.deepEqual(resolvedWorkspaceCalls, [WORKSPACE_A])

  const explicitRes = await routeModule.GET(
    new Request(`https://mikka.example/api/billing/catalog?workspace=${WORKSPACE_B}`),
  )
  assert.equal(explicitRes.status, 200)
  assert.equal(explicitRes.headers.get('cache-control'), 'private, no-store')
  const explicitBody = billingCatalogViewSchema.parse(await explicitRes.json())
  assert.equal(explicitBody.activeOffer, null)
  assert.deepEqual(resolvedWorkspaceCalls, [WORKSPACE_A, WORKSPACE_B])
})

test('the catalog client keeps a pending read separate from an empty top-up list without hiding plans', async () => {
  resolvedWorkspaceCalls.length = 0
  const ready = Promise.withResolvers<void>()
  let clientReads = 0
  const fromRoute: typeof fetch = async (input, init) => {
    clientReads++
    assert.equal(init?.method, 'GET')
    assert.equal(init?.cache, 'no-store')
    assert.equal(init?.credentials, 'same-origin')
    await ready.promise
    return routeModule.GET(new Request(new URL(String(input), 'https://mikka.example'), init))
  }
  let completed = false
  const pending = fetchBillingCatalog(WORKSPACE_B, fromRoute).then(catalog => { completed = true; return catalog })
  await Promise.resolve()
  assert.equal(completed, false, 'pending must not resolve to fallback prices')
  assert.equal(clientReads, 1)
  assert.deepEqual(resolvedWorkspaceCalls, [])

  ready.resolve()
  const unavailable = await pending
  assert.equal(unavailable.configured, true, 'billing configuration is not top-up availability')
  assert.equal(unavailable.plans[0]?.id, 'pro')
  assert.deepEqual(unavailable.topUpPrices, [])
  assert.deepEqual(unavailable.creditConversion.topUpAmountsUsd, [])
  assert.deepEqual(formatCreditRateParams(unavailable.creditConversion).topUpAmounts, [])
  assert.deepEqual(DEFAULT_CREDIT_CONVERSION.topUpAmountsUsd, [])
  assert.deepEqual(resolvedWorkspaceCalls, [WORKSPACE_B])

  const available = await fetchBillingCatalog(WORKSPACE_A, fromRoute)
  assert.deepEqual(formatCreditRateParams(available.creditConversion).topUpAmounts, [{ usd: 7.35, points: 735, formattedAmount: '$7.35' }])
  const [published] = available.topUpPrices ?? []
  assert.deepEqual(published, { priceId: topUpPrice, amountCents: 735, currency: 'usd' })
  assert.equal(formatCatalogCurrency(published.amountCents, published.currency, 'en'), '$7.35')
  assert.deepEqual(await resolveStripeTopUpPrice(topUpConfig, published.priceId, stripePriceList), {
    ...published, productId: topUpProduct, livemode: false,
  })
  await assert.rejects(fetchBillingCatalog(FOREIGN_WORKSPACE, fromRoute), (error: unknown) =>
    error instanceof BillingCatalogError && error.status === 403 && error.code === 'workspaceAccessDenied')
  assert.equal(clientReads, 3, 'one read per explicitly requested workspace; never polls or retries')
})

test('GET /api/billing/catalog rejects invalid workspace query, unauthorized workspaces, and cross-workspace PATs with 403', async () => {
  resolvedWorkspaceCalls.length = 0

  const invalidRes = await routeModule.GET(
    new Request('https://mikka.example/api/billing/catalog?workspace=not-a-uuid'),
  )
  assert.equal(invalidRes.status, 403)
  assert.equal(invalidRes.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await invalidRes.json(), { error: 'workspaceAccessDenied' })
  assert.equal(resolvedWorkspaceCalls.length, 0)

  const foreignRes = await routeModule.GET(
    new Request(`https://mikka.example/api/billing/catalog?workspace=${FOREIGN_WORKSPACE}`),
  )
  assert.equal(foreignRes.status, 403)
  assert.equal(foreignRes.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await foreignRes.json(), { error: 'workspaceAccessDenied' })
  assert.equal(resolvedWorkspaceCalls.length, 0)

  currentTokenWorkspaceId = WORKSPACE_A
  try {
    const crossPatRes = await routeModule.GET(
      new Request(`https://mikka.example/api/billing/catalog?workspace=${WORKSPACE_B}`),
    )
    assert.equal(crossPatRes.status, 403)
    assert.equal(crossPatRes.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await crossPatRes.json(), { error: 'workspaceAccessDenied' })
    assert.equal(resolvedWorkspaceCalls.length, 0)

    const allowedPatRes = await routeModule.GET(
      new Request(`https://mikka.example/api/billing/catalog?workspace=${WORKSPACE_A}`),
    )
    assert.equal(allowedPatRes.status, 200)
    assert.equal(allowedPatRes.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(resolvedWorkspaceCalls, [WORKSPACE_A])
  } finally {
    currentTokenWorkspaceId = undefined
  }
})
