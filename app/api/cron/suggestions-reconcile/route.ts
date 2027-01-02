import { withRequestLog } from '@/lib/request-log'
import { cronJob } from '@/lib/background'
import { defineRoute } from '@/lib/primitives/define-route'
import { safeErrorSummary } from '@/lib/primitives/cleanup'
import { SpanStatusCode, trace, type Attributes } from '@opentelemetry/api'
import { reconcileSuggestions, type ReconcileResult } from '@/lib/suggestions/reconcile'
import { reconcileOfficialGitHubRelays, type OfficialRelayRecoveryResult } from '@/lib/github/official-relay-recovery'

export const maxDuration = 60

/** Leaves time to answer before maxDuration; whoever is left is read by the next run. */
const BUDGET_MS = 40_000

// Called hourly by the Cloudflare Worker in cloudflare/suggestions-cron.
//
// Documented exception to "GET is strictly read-only": this is a scheduled endpoint
// that accepts only GET. It writes, so it accepts nothing but the exact CRON_SECRET
// bearer (503 when unset, 401 otherwise, before any read or write), and every write it makes is
// idempotent, so a repeated or overlapping run converges on the same state. See docs/suggestions-cron.md.
const handleGET = defineRoute(
  { auth: 'cron-secret', origin: 'any', workspace: 'none' },
  async () => {
    const started = Date.now()
    // Independent: a throw in one never stops or hides the other. Each failure is logged by name
    // only (no error message, which could carry a secret) and the status is non-2xx.
    const [suggestions, relay] = await Promise.allSettled([
      reconcileSuggestions({ deadline: started + BUDGET_MS }),
      reconcileOfficialGitHubRelays({ deadline: started + BUDGET_MS }),
    ])
    if (suggestions.status === 'rejected') console.error('suggestions reconcile failed')
    if (relay.status === 'rejected') console.error('official GitHub relay recovery failed')
    const result = suggestions.status === 'fulfilled' ? suggestions.value : null
    const officialGitHubRelay = relay.status === 'fulfilled' ? relay.value
      : { enabled: true, claimed: 0, delivered: 0, failed: 1, deferred: 0, expired: 0, purged: 0 }
    const github = result?.github
    const deferred = github && 'complete' in github
    const outcome = {
      suggestions: suggestions.status === 'rejected' ? 'failed' : deferred ? 'deferred' : 'ok',
      officialGitHubRelay: relay.status === 'fulfilled' ? 'ok' : 'failed',
    }
    const failed = !result || Object.values(result.failed).some(Boolean) || (github && 'errors' in github && github.errors)
      || officialGitHubRelay.failed
    const status = failed ? 502 : !github?.configured ? 503 : deferred ? 202 : 200
    recordOutcome(suggestions, relay, status)
    return Response.json({ ...result, officialGitHubRelay, outcome }, {
      status,
      headers: { 'Cache-Control': 'no-store' },
    })
  },
)

/** The existing cron span owns only closed result metadata, never response content. */
function recordOutcome(
  suggestions: PromiseSettledResult<ReconcileResult>,
  relay: PromiseSettledResult<OfficialRelayRecoveryResult>,
  status: 200 | 202 | 502 | 503,
): void {
  try {
    const span = trace.getActiveSpan()
    if (!span?.isRecording()) return
    const prefix = 'mikka.cron.suggestions_reconcile.'
    const attributes: Attributes = {
      [prefix + 'result']: { 200: 'ok', 202: 'deferred', 502: 'failed', 503: 'unconfigured' }[status],
      [prefix + 'suggestions_settlement']: suggestions.status,
      [prefix + 'relay_settlement']: relay.status,
    }
    if (suggestions.status === 'fulfilled') {
      const { failed, github } = suggestions.value
      const sources = new Set(['github', 'composio', 'gmail', 'notion'])
      const failures = Object.entries(failed)
      attributes[prefix + 'suggestions_failed'] = failures.some(([, count]) => Boolean(count))
      attributes[prefix + 'other_source_failed'] = failures.some(([source, count]) => !sources.has(source) && Boolean(count))
      for (const [source, count] of failures) {
        if (sources.has(source) && Number.isSafeInteger(count) && count >= 0) attributes[prefix + 'failed_' + source] = count
      }
      if (github) {
        if (typeof github.configured === 'boolean') attributes[prefix + 'github_configured'] = github.configured
        if ('errors' in github && Number.isSafeInteger(github.errors) && github.errors >= 0) attributes[prefix + 'github_errors'] = github.errors
      }
    }
    // Response fallbacks for rejected work do not measure completed work.
    if (relay.status === 'fulfilled') {
      if (typeof relay.value.enabled === 'boolean') attributes[prefix + 'relay_enabled'] = relay.value.enabled
      for (const field of ['claimed', 'delivered', 'failed', 'deferred', 'expired', 'purged'] as const) {
        const count = relay.value[field]
        if (Number.isSafeInteger(count) && count >= 0) attributes[`${prefix}relay_${field}`] = count
      }
    }
    span.setAttributes(attributes)
    if (status === 502) span.setStatus({ code: SpanStatusCode.ERROR })
  } catch (error) {
    // Log only bounded error metadata (never message, which may carry sensitive details); observing never changes the response.
    console.warn('[cron:suggestions-reconcile] Failed to record outcome span attributes', safeErrorSummary(error))
  }
}

export const GET = withRequestLog('/api/cron/suggestions-reconcile', cronJob('suggestions-reconcile', handleGET))
