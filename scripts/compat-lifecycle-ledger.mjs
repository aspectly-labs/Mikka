// R4 Compatibility-Shim Lifecycle Ledger validator.
// Enforces that every temporary compatibility shim declares owner, reason,
// falsifiable retireCondition, valid verifyDeleteBy ISO date, and canonicalReplacement.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const COMPAT_LEDGER_PATH = 'scripts/compat-lifecycle-ledger.json'

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const KEBAB_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function isValidIsoDate(value) {
  if (typeof value !== 'string') return false
  const match = ISO_DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day
  )
}

export function validateCompatLifecycleLedger(root = process.cwd(), ledgerRelPath = COMPAT_LEDGER_PATH) {
  const errors = []
  const fullPath = resolve(root, ledgerRelPath)
  if (!existsSync(fullPath)) {
    return { errors: [`${ledgerRelPath}: missing compatibility-shim lifecycle ledger`] }
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
  } catch (error) {
    return { errors: [`${ledgerRelPath}: invalid JSON (${error.message})`] }
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.shims)) {
    return { errors: [`${ledgerRelPath}: must be a JSON object with a "shims" array`] }
  }

  const seenIds = new Set()
  const seenPaths = new Set()

  for (let i = 0; i < parsed.shims.length; i += 1) {
    const entry = parsed.shims[i]
    const label = `${ledgerRelPath}#shims[${i}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label}: entry must be an object`)
      continue
    }

    if (typeof entry.id !== 'string' || !KEBAB_ID_RE.test(entry.id)) {
      errors.push(`${label}: "id" must be a non-empty kebab-case string`)
    } else if (seenIds.has(entry.id)) {
      errors.push(`${label}: duplicate shim id "${entry.id}"`)
    } else {
      seenIds.add(entry.id)
    }

    if (typeof entry.path !== 'string' || entry.path.trim().length === 0 || entry.path.startsWith('/') || entry.path.includes('..')) {
      errors.push(`${label}: "path" must be a safe repo-relative path`)
    } else if (seenPaths.has(entry.path)) {
      errors.push(`${label}: duplicate shim path "${entry.path}"`)
    } else {
      seenPaths.add(entry.path)
      if (!existsSync(resolve(root, entry.path))) {
        errors.push(`${label}: shim path "${entry.path}" does not exist on disk (retire the ledger entry once deleted)`)
      }
    }

    for (const field of ['owner', 'reason', 'retireCondition', 'canonicalReplacement']) {
      if (typeof entry[field] !== 'string' || entry[field].trim().length < 3) {
        errors.push(`${label}: "${field}" must be a non-empty string`)
      }
    }

    if (!isValidIsoDate(entry.verifyDeleteBy)) {
      errors.push(`${label}: "verifyDeleteBy" must be a valid YYYY-MM-DD ISO date`)
    }
  }

  return { errors, count: parsed.shims.length }
}
