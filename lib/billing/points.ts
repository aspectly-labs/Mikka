export const POINTS_PER_USD = 100
export const MICRO_USD_PER_POINT = 1_000_000 / POINTS_PER_USD
export const POINTS_PURCHASE_AMOUNTS = [5, 10, 25, 50] as const

/** Converts whole points to whole USD cents using floor rounding consistently across catalog, checkout, and webhooks. */
export function pointsToCreditCents(points: number): number {
  return Math.floor((points * 100) / POINTS_PER_USD)
}

/** Purchased top-up credits expire 12 months after purchase (#3328). */
const TOPUP_EXPIRY_MONTHS = 12

/** Computes the UTC expiration timestamp 12 calendar months after purchase, clamping leap-day dates. */
export function purchasedGrantExpiresAt(purchasedAt: Date): Date {
  const totalMonths = purchasedAt.getUTCFullYear() * 12 + purchasedAt.getUTCMonth() + TOPUP_EXPIRY_MONTHS
  const year = Math.floor(totalMonths / 12)
  const month = totalMonths % 12
  const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const day = Math.min(purchasedAt.getUTCDate(), maxDay)
  return new Date(Date.UTC(
    year,
    month,
    day,
    purchasedAt.getUTCHours(),
    purchasedAt.getUTCMinutes(),
    purchasedAt.getUTCSeconds(),
    purchasedAt.getUTCMilliseconds(),
  ))
}
