import { posthogConfig } from '@/lib/posthog-config'
import { cloudAnalyticsSignal } from '@/lib/analytics/browser'

// The web entry loads PostHog only after first paint. Module evaluation starts the SDK once.
if (posthogConfig.token) {
  const start = () => { if (!cloudAnalyticsSignal(window).aborted) void import('@/lib/analytics/posthog-init').catch(() => {}) }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 3000 })
  else window.setTimeout(start, 1)
}
