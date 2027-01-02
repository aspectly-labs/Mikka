import { randomBytes } from "node:crypto"
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { dirname } from "node:path"

/**
 * Write a unique temp file (`O_EXCL | O_NOFOLLOW`, mode `0600`), fsync it, then
 * atomically rename over the target so a crash or error never leaves a half-written
 * file or leaked secret temp file (`runs.json`, `device.json`, `cli-auth.json`, acks).
 */
export function writeFileAtomic(file: string, data: string, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(tmp, flags, mode)
  let closed = false
  try {
    if (process.platform !== "win32") fchmodSync(fd, mode)
    writeSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    closed = true
    renameSync(tmp, file)
  } catch (error) {
    if (!closed) closeSync(fd)
    rmSync(tmp, { force: true })
    throw error
  }
}

export function writeJsonAtomic(file: string, value: unknown) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

/** Parsed JSON, or `undefined` when the file is missing or unreadable. */
export function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}
