/**
 * T3 — Client-safe Billing Catalog contracts and Zod schemas.
 *
 * Strictly free of `server-only`, database, or Node-only imports so Web,
 * Desktop, and native clients can consume server-issued pricing and offers
 * without hardcoding amounts, credit rates, or machine SKU prices.
 */
import { z } from 'zod'
import {
  E2B_MACHINE_SIZES,
  MACHINE_SIZES,
  selectableE2BMachineSizeOptions,
  selectableMachineSizeOptions,
  type E2BMachineSize,
  type MachineSize,
} from '@/lib/cloud-computer/machine-pricing'
import { POINTS_PER_USD, POINTS_PURCHASE_AMOUNTS } from './hosted-usage'

const MICRO_USD_PER_POINT = 1_000_000 / POINTS_PER_USD
const MACHINE_SIZE_IDS = Object.keys(MACHINE_SIZES) as [MachineSize, ...MachineSize[]]
const E2B_MACHINE_SIZE_IDS = E2B_MACHINE_SIZES as [E2BMachineSize, ...E2BMachineSize[]]
const isoDatetimeSchema = z.iso.datetime({ offset: true })

export const billingPlanCatalogEntrySchema = z.object({
  id: z.string().min(1),
  plan: z.enum(['pro', 'enterprise']),
  name: z.string().min(1),
  stripePriceId: z.string().min(1).nullable(),
  amountCents: z.number().int().nonnegative(),
  currency: z.string().min(1),
  interval: z.enum(['month', 'year']),
  includedCreditCents: z.number().int().nonnegative(),
  includedPoints: z.number().int().nonnegative(),
  seatModel: z.enum(['per_workspace', 'per_seat']),
  active: z.boolean(),
}).strict()

export type BillingPlanCatalogEntry = z.infer<typeof billingPlanCatalogEntrySchema>

const creditConversionSchema = z.object({
  pointsPerUsd: z.number().int().positive(),
  microUsdPerPoint: z.number().int().positive(),
  currency: z.string().min(1),
  displayAmountCents: z.number().int().positive(),
  displayPoints: z.number().int().positive(),
  topUpAmountsUsd: z.array(z.number().positive()).readonly(),
}).strict()

export type CreditConversionMetadata = z.infer<typeof creditConversionSchema>

const machineSkuCatalogEntrySchema = z.object({
  id: z.enum(MACHINE_SIZE_IDS),
  vcpu: z.number().positive(),
  memoryGib: z.number().positive(),
  hourlyRateCents: z.number().int().nonnegative(),
  hourlyUsd: z.number().nonnegative(),
  isDefault: z.boolean(),
  provider: z.enum(['cloudflare', 'e2b']),
}).strict()

export type MachineSkuCatalogEntry = z.infer<typeof machineSkuCatalogEntrySchema>

const e2bMachineSkuCatalogEntrySchema = z.object({
  id: z.enum(E2B_MACHINE_SIZE_IDS),
  vcpu: z.number().positive(),
  memoryGib: z.number().positive(),
  hourlyRateCents: z.number().int().nonnegative(),
  hourlyUsd: z.number().nonnegative(),
  perSecondMicroUsd: z.number().nonnegative(),
  isDefault: z.boolean(),
  provider: z.literal('e2b'),
}).strict()

export type E2BMachineSkuCatalogEntry = z.infer<typeof e2bMachineSkuCatalogEntrySchema>

export const billingActiveOfferSchema = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.enum(['intro_period', 'discount', 'trial']),
  planId: z.string().min(1),
  introAmountCents: z.number().int().nonnegative(),
  introInterval: z.enum(['week', 'month']),
  regularAmountCents: z.number().int().positive(),
  regularInterval: z.enum(['month', 'year']),
  introCreditCents: z.number().int().nonnegative(),
  endsAt: isoDatetimeSchema,
}).strict()

export type BillingActiveOffer = z.infer<typeof billingActiveOfferSchema>

export const billingCatalogViewSchema = z.object({
  currency: z.string().min(1),
  configured: z.boolean(),
  plans: z.array(billingPlanCatalogEntrySchema),
  creditConversion: creditConversionSchema,
  machineSkus: z.array(machineSkuCatalogEntrySchema),
  e2bMachineSkus: z.array(e2bMachineSkuCatalogEntrySchema).optional(),
  activeOffer: billingActiveOfferSchema.nullable(),
  fetchedAt: isoDatetimeSchema,
}).strict()

export type BillingCatalogView = z.infer<typeof billingCatalogViewSchema>

export const DEFAULT_CREDIT_CONVERSION: CreditConversionMetadata = Object.freeze({
  pointsPerUsd: POINTS_PER_USD,
  microUsdPerPoint: MICRO_USD_PER_POINT,
  currency: 'usd',
  displayAmountCents: 100,
  displayPoints: POINTS_PER_USD,
  topUpAmountsUsd: Object.freeze([...POINTS_PURCHASE_AMOUNTS]),
})

/** Derives provisionable machine SKUs from the canonical machine-pricing table. */
export function deriveMachineSkuCatalog(): MachineSkuCatalogEntry[] {
  return selectableMachineSizeOptions().map(option => ({
    id: option.id,
    vcpu: option.vcpu,
    memoryGib: option.ramGib,
    hourlyRateCents: Math.round(option.hourlyUsd * 100),
    hourlyUsd: option.hourlyUsd,
    isDefault: option.isDefault,
    provider: 'cloudflare' as const,
  }))
}

/** Derives E2B sandbox SKUs and per-awake-second pricing from the canonical table. */
export function deriveE2BMachineSkuCatalog(): E2BMachineSkuCatalogEntry[] {
  return selectableE2BMachineSizeOptions().map(option => ({
    id: option.id,
    vcpu: option.vcpu,
    memoryGib: option.ramGib,
    hourlyRateCents: option.hourlyRateCents,
    hourlyUsd: option.hourlyUsd,
    perSecondMicroUsd: option.perSecondMicroUsd,
    isDefault: option.isDefault,
    provider: 'e2b' as const,
  }))
}
