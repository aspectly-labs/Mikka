import { isAbsolute, resolve } from 'node:path'

const WINDOWS_NAMED_PIPE = /^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/

/** Validates and normalizes an absolute filesystem path before FS or process operations. */
export function assertSafeAbsolutePath(value: string, label = 'path'): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`Invalid ${label}: expected an absolute path`)
  }
  if (value.split(/[\\/]/).includes('..')) {
    throw new Error(`Invalid ${label}: traversal segments are not allowed`)
  }
  return resolve(value)
}

/** Validates a local IPC socket path (POSIX absolute path or Windows named pipe). */
export function assertSafeIpcPath(value: string, label = 'socket path'): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    throw new Error(`Invalid ${label}`)
  }
  if (process.platform === 'win32' && WINDOWS_NAMED_PIPE.test(value)) return value
  return assertSafeAbsolutePath(value, label)
}
