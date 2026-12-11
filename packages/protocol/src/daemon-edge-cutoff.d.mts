export const CLIENT_VERSION_HEADER: 'x-mikka-client-version'
export const DEVICE_SESSION_HEADER: 'x-mikka-device-session'
export const DEVICE_SESSION_VERSION: 1
export const MIN_DAEMON_VERSION: '0.0.456'
export const SOURCE_DAEMON_VERSION: '0.0.1'
export const UPDATE_REQUIRED_STATUS: 426

export function deviceSessionSupported(request: Request): boolean
export function releasedDaemonVersionTooOld(version: unknown): boolean
export function classifyDeviceRoute(pathname: string): 'retired-heartbeat' | 'device-route' | null
export function daemonUpgradeEdgeResponse(method?: string): Response
export function retiredHeartbeatEdgeResponse(method?: string): Response
export function legacyDaemonEdgeResponse(request: Request): Response | null
