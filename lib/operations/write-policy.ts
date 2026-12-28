import { z } from 'zod'

// Numeric versions are pinned receipts for operations created before the settings change.
export const DIRECT_APP_WRITE_VERSION = 'direct'
export const writePolicyVersion = z.union([z.literal(DIRECT_APP_WRITE_VERSION), z.string().regex(/^\d+(?::\d+)?$/)])

export const workspacePolicyVersion = z.string().regex(/^(0|[1-9]\d*)$/)
export const writeAction = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

// A stored ask predates ADR 2026-11-27-1615. It reads as allow on every path.
export const storedWritePermissions = z.record(writeAction,
  z.enum(['allow', 'ask', 'deny']).transform(value => value === 'ask' ? 'allow' as const : value))
