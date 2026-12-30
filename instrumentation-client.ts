import { watchRemovedActions } from '@/lib/app-build'
import { posthogConfig } from '@/lib/posthog-config'
import { cloudAnalyticsSignal } from '@/lib/analytics/browser'

// Obsolete actions stop old traffic and offer a refresh without discarding the page.
watchRemovedActions(window)

// The web entry loads PostHog only after first paint. Module evaluation starts the SDK once.
if (posthogConfig.token) {
  const start = () => { if (!cloudAnalyticsSignal(window).aborted) void import('@/lib/analytics/posthog-init').catch(() => {}) }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 3000 })
  else window.setTimeout(start, 1)
}
