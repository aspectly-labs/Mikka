// Pure client/daemon version wire constants shared by the typed protocol
// modules and the dependency-free Cloudflare edge cutoff. Keep this module
// free of npm and Node imports so every consumer can bundle it in workerd.
export const DEVICE_SESSION_HEADER = 'x-mikka-device-session'
export const DEVICE_SESSION_VERSION = 1
export const CLIENT_VERSION_HEADER = 'x-mikka-client-version'
export const MIN_DAEMON_VERSION = '0.0.456'
export const SOURCE_DAEMON_VERSION = '0.0.1'
export const UPDATE_REQUIRED_STATUS = 426
