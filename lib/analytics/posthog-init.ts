import posthog from 'posthog-js'
import { posthogConfig } from '@/lib/posthog-config'
import { redactReplayRequest, sanitizeAnalyticsEvent } from '@/lib/analytics-policy'
import { acceptanceReplayOptIn, installReplayReadiness } from '@/lib/replay-readiness'
import { getNodeEnv } from '@/lib/env/public'
import { cloudAnalyticsSignal } from './browser'

// A server switch can occur while the lazy bundle is still loading.
const lifetime = cloudAnalyticsSignal(window)
if (posthogConfig.token && !lifetime.aborted) {
  const replayReadiness = installReplayReadiness(window)
  posthog.init(posthogConfig.token, {
  api_host: posthogConfig.apiHost,
  ui_host: posthogConfig.uiHost,
  defaults: '2026-05-30',
  persistence: 'memory',
  reuseAnonymousId: true,
  opt_out_useragent_filter: acceptanceReplayOptIn(window),
  person_profiles: 'identified_only',
  // Off: with either on, the SDK stores the first page's raw URL and referrer
  // ($initial_person_info) before before_send runs, and sends them, query and
  // share token included, as person_properties on every /flags request, which
  // no hook sanitizes. Acquisition comes from lib/first-touch.ts and the SDK's
  // $session_entry_* properties, both bounded by lib/analytics-policy.ts.
  // tests/posthog-flags-privacy.test.mjs runs the real SDK to hold this.
  save_campaign_params: false,
  save_referrer: false,
  disable_capture_url_hashes: true,
  disable_conversations: true,
  autocapture: false,
  capture_pageview: false,
  capture_pageleave: false,
  // A render crash, a throwing click handler and an unhandled rejection reach
  // this product only through `$exception` (lib/analytics-policy.ts scrubs it).
  // Console errors stay off: they carry whatever a log call was given.
  capture_exceptions: { capture_unhandled_errors: true, capture_unhandled_rejections: true, capture_console_errors: false },
  capture_performance: false,
  capture_heatmaps: false,
  capture_dead_clicks: false,
  // Only this application's API hosts receive opaque person/session headers.
  tracing_headers: [window.location.hostname],
  disable_session_recording: false,
  session_recording: {
    maskAllInputs: true,
    maskTextSelector: '*',
    maskAllElementAttributes: true,
    blockSelector: 'img,video,audio,canvas,iframe,object,embed,input[type="hidden"],input[type="file"],[contenteditable="true"]',
    captureJsonLd: false,
    inlineStylesheet: false,
    recordCrossOriginIframes: false,
    captureCanvas: { recordCanvas: false },
    recordHeaders: false,
    recordBody: false,
    maskCapturedNetworkRequestFn: redactReplayRequest,
    sampleRate: 1,
  },
  enable_recording_console_log: false,
  disable_surveys: true,
  disable_product_tours: true,
  disable_web_experiments: true,
  before_send: event => {
    if (lifetime.aborted) return null
    const sanitized = sanitizeAnalyticsEvent(event)
    replayReadiness.observe(sanitized)
    return sanitized
  },
    loaded: client => {
      const stop = () => {
        client.set_config({ tracing_headers: [] })
        void client.shutdown()
      }
      if (lifetime.aborted) return stop()
      lifetime.addEventListener('abort', stop, { once: true })
      replayReadiness.bind(client)
      client.register({ app: 'mikka', environment: getNodeEnv(), runtime: window.mikka?.app?.runtime === 'electron' ? 'electron' : 'browser' })
    },
  })
}
