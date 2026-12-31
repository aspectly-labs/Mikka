import { OFFICIAL_WEB_URL } from '../web-connection/policy'

const documents = new WeakMap<Window, AbortController>()

/** Analytics belongs to one Cloud document. Once a custom server is chosen
 * or probed, do not restart recording in a document that held its data. */
function lifetime(target: Window) {
  let controller = documents.get(target)
  if (!controller) {
    controller = new AbortController()
    const app = new URL(OFFICIAL_WEB_URL)
    const { origin, pathname } = target.location
    if (origin !== app.origin || !(pathname === app.pathname || pathname.startsWith(app.pathname + '/'))) controller.abort()
    documents.set(target, controller)
  }
  return controller
}

export const cloudAnalyticsSignal = (target: Window) => lifetime(target).signal
export const stopCloudAnalytics = (target: Window) => lifetime(target).abort()
