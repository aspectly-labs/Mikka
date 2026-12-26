import { mobileWebTarget } from './mobile-web-target'

const reference = /^[A-Za-z0-9_-]{43}$/

/** A navigation reference carries no account authority or entity coordinates. */
export const isTaskReference = (value: unknown): value is string => typeof value === 'string' && reference.test(value)

export function mobileTaskTarget(value: unknown) {
  if (typeof value !== 'string' || mobileWebTarget(value) !== value) return null
  const target = new URL(value, 'https://mikka.invalid')
  return target.pathname === '/' && target.searchParams.has('issue') ? value : null
}
