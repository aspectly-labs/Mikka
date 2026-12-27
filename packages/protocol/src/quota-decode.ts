// Official subscription quota payload decoding shared by the device daemon and
// the control plane. Payload fields are adapted from codeburn (MIT), Copyright
// (c) 2026 AgentSeal. See packages/protocol/THIRD_PARTY_NOTICES.md.
import type { QuotaSnapshot, QuotaWindow, QuotaWindowKind } from "./quota"

// A value that looks like a credential is dropped instead of copied into a
// plan or model name.
const SECRET_SHAPE = /bearer\s|sk-ant-|sk-[a-z0-9_-]{8,}|eyJ[a-z0-9_-]{8,}|ya29\.|gh[opusr]_/i

/** Vendor percentages are 0..100. Returns a 0..1 fraction, or null. */
export function percentPoints(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  return Math.min(1, value / 100)
}

export function ratio(used: unknown, limit: unknown): number | null {
  if (typeof used !== "number" || typeof limit !== "number") return null
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null
  if (used < 0 || limit <= 0) return null
  return Math.min(1, used / limit)
}

export function isoString(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  return new Date(parsed).toISOString()
}

/** Codex `reset_at` is unix seconds. */
export function isoUnixSeconds(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  const ms = value * 1000
  if (ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) return null
  return new Date(ms).toISOString()
}

export function cleanText(value: unknown, max = 40): string | null {
  if (typeof value !== "string") return null
  if (SECRET_SHAPE.test(value)) return null
  const cleaned = value.replace(/[^\p{L}\p{N} .+_-]/gu, "").trim().slice(0, max)
  return cleaned.length > 0 ? cleaned : null
}

function codexWindowKind(seconds: number): QuotaWindowKind {
  if (seconds >= 18_000 && seconds < 19_000) return "five_hour"
  if (seconds >= 604_800 && seconds < 605_000) return "weekly"
  if (seconds >= 86_400 && seconds < 87_000) return "daily"
  if (seconds > 0 && seconds < 7_200) return "hourly"
  if (seconds >= 2_400_000 && seconds < 2_800_000) return "monthly"
  return "other"
}

const CODEX_PLANS: Record<string, string> = {
  plus: "Plus",
  pro: "Pro",
  pro_lite: "Pro Lite",
  prolite: "Pro Lite",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  free: "Free",
  go: "Go",
}

export function codexPlanLabel(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  const key = value.trim().toLowerCase().replace(/[_-]usage[_-]based$/, "")
  return cleanText(CODEX_PLANS[key] ?? value.trim())
}

function codexWindowFrom(value: unknown, model?: string): QuotaWindow | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  const used = percentPoints(row.used_percent)
  if (used === null) return null
  const seconds = typeof row.limit_window_seconds === "number" ? row.limit_window_seconds : 0
  const name = model ? cleanText(model) : null
  return {
    kind: codexWindowKind(seconds),
    used,
    resetsAt: isoUnixSeconds(row.reset_at),
    ...(name ? { model: name } : {}),
  }
}

export function decodeCodexUsage(body: unknown): { plan: string | null; windows: QuotaWindow[] } | null {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {}
  const rateLimit = data.rate_limit && typeof data.rate_limit === "object" ? data.rate_limit as Record<string, unknown> : {}
  const windows: QuotaWindow[] = []
  for (const key of ["primary_window", "secondary_window"]) {
    const window = codexWindowFrom(rateLimit[key])
    if (window) windows.push(window)
  }
  if (Array.isArray(data.additional_rate_limits)) {
    for (const additional of data.additional_rate_limits) {
      if (!additional || typeof additional !== "object") continue
      const row = additional as Record<string, unknown>
      const name = typeof row.limit_name === "string" ? row.limit_name : ""
      const limits = row.rate_limit && typeof row.rate_limit === "object" ? row.rate_limit as Record<string, unknown> : {}
      for (const key of ["primary_window", "secondary_window"]) {
        const window = codexWindowFrom(limits[key], name)
        if (window) windows.push(window)
      }
    }
  }
  if (windows.length === 0) return null
  return { plan: codexPlanLabel(data.plan_type), windows }
}

export interface ClaudeCredentialMeta {
  subscriptionType?: string
  rateLimitTier?: string
}

export function claudePlanLabel(credential: ClaudeCredentialMeta): string | null {
  const subscriptionType = credential.subscriptionType?.toLowerCase() ?? ""
  const tier = credential.rateLimitTier?.toLowerCase() ?? ""
  const hasMax20 = tier.includes("max_20x") || tier.includes("max20x") || tier.includes("max-20x")
  const hasMax = tier.includes("max")
  let label = "Subscription"
  if (subscriptionType === "team" || (subscriptionType === "" && tier.includes("team"))) label = hasMax ? "Team Premium" : "Team"
  else if (subscriptionType === "enterprise" || (subscriptionType === "" && tier.includes("enterprise"))) label = hasMax ? "Enterprise Premium" : "Enterprise"
  else if (subscriptionType === "max" || hasMax) label = hasMax20 ? "Max 20x" : "Max 5x"
  else if (subscriptionType === "pro" || tier.includes("pro")) label = "Pro"
  return cleanText(label)
}

function claudeWindowFrom(kind: QuotaWindow["kind"], value: unknown, model?: string): QuotaWindow | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  const used = percentPoints(row.utilization ?? row.percent)
  if (used === null) return null
  const name = model ? cleanText(model) : null
  return {
    kind,
    used,
    resetsAt: isoString(row.resets_at),
    ...(name ? { model: name } : {}),
  }
}

export function decodeClaudeUsage(body: unknown, credential: ClaudeCredentialMeta): { plan: string | null; windows: QuotaWindow[] } | null {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {}
  const windows: QuotaWindow[] = []
  const five = claudeWindowFrom("five_hour", data.five_hour)
  const weekly = claudeWindowFrom("weekly", data.seven_day)
  const opus = claudeWindowFrom("weekly", data.seven_day_opus, "Opus")
  const sonnet = claudeWindowFrom("weekly", data.seven_day_sonnet, "Sonnet")
  for (const row of [five, weekly, opus, sonnet]) if (row) windows.push(row)
  const seen = new Set(windows.map(row => row.model?.toLowerCase()).filter(model => model !== undefined))
  if (Array.isArray(data.limits)) {
    for (const item of data.limits) {
      if (!item || typeof item !== "object") continue
      const row = item as Record<string, unknown>
      const scope = row.scope as { model?: { display_name?: unknown } } | undefined
      const display = scope?.model?.display_name
      if (row.kind !== "weekly_scoped" || typeof display !== "string") continue
      const name = cleanText(display)
      if (!name || seen.has(name.toLowerCase())) continue
      const window = claudeWindowFrom("weekly", row, name)
      if (!window) continue
      seen.add(name.toLowerCase())
      windows.push(window)
    }
  }
  if (windows.length === 0) return null
  return { plan: claudePlanLabel(credential), windows }
}

/** Reads official worker quota metadata without copying raw diagnostics into failure output. */
export function readSubscriptionQuota(provider: "codex" | "claude", response: { status: number; body: unknown }): QuotaSnapshot {
  const result: QuotaSnapshot = { vendor: provider === "codex" ? "codex" : "claude_code", source: "official", status: "unknown", windows: [], plan: null, observedAt: new Date().toISOString() }
  try {
    // Credits and extra usage are account billing preferences, not evidence
    // that the subscription allowance is unavailable. Read the plan's meter.
    const decoded = provider === "codex" ? decodeCodexUsage(response.body) : decodeClaudeUsage(response.body, {})
    if (response.status === 200 && decoded) return { ...result, ...decoded, status: "ok" }
  } catch { /* Unknown is fail-closed; no refresh, retry or alternative account. */ }
  return result
}
