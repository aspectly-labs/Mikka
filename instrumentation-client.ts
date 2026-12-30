import { posthogConfig } from '@/lib/posthog-config'

// The web entry loads PostHog only after first paint. Module evaluation starts the SDK once.
if (posthogConfig.token) {
  const start = () => { void import('@/lib/analytics/posthog-init').catch(() => {}) }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 3000 })
  else window.setTimeout(start, 1)
}
