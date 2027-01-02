import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import {
  CodingWorkspaceError, visibleWorkspacePath, type WorkspaceReadCommand,
} from '@mikka/protocol/coding-workspace'
import { remoteKey } from '@mikka/protocol/repository'
import type { JournalEntry } from '../runs/journal'

export type PinnedRootStrategy = 'linux' | 'posix' | 'win32'
export type PinnedRootOptions = { strategy?: PinnedRootStrategy; platform?: NodeJS.Platform }

export type PinnedWorkspaceRoot = {
  readonly strategy: PinnedRootStrategy
  readonly path: string
  readonly originalPath: string
  readonly handle: FileHandle | null
  readonly device: bigint
  readonly inode: bigint
  readonly mountId: string | null
  readonly gitPath: string
  close(): Promise<void>
}

type WalkedSegment = { fullPath: string; dev: bigint; ino: bigint; directory: boolean }

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const denied = (cause?: unknown) => cause === undefined
  ? new CodingWorkspaceError('workspace_path_unavailable')
  : new CodingWorkspaceError('workspace_path_unavailable', { cause })
const conflict = (cause?: unknown) => cause === undefined
  ? new CodingWorkspaceError('workspace_version_conflict')
  : new CodingWorkspaceError('workspace_version_conflict', { cause })
const unavailable = (cause?: unknown) => cause === undefined
  ? new CodingWorkspaceError('workspace_checkout_unavailable')
  : new CodingWorkspaceError('workspace_checkout_unavailable', { cause })

export const statFence = (stat: BigIntStats) =>
  digest(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.mode}`)

export function missing(error: unknown): boolean {
  if (error instanceof CodingWorkspaceError && error.code === 'workspace_version_conflict') return false
  for (let depth = 0; error && typeof error === 'object' && depth < 8; depth++) {
    if ('code' in error && error.code === 'ENOENT') return true
    error = 'cause' in error ? error.cause : null
  }
  return false
}

function defaultPinnedRootStrategy(platform: NodeJS.Platform = process.platform): PinnedRootStrategy {
  if (platform === 'linux') return 'linux'
  if (platform === 'win32') return 'win32'
  return 'posix'
}

function normalizePath(filePath: string, strategy: PinnedRootStrategy): string {
  const normalized = strategy === 'win32' ? filePath.replaceAll('\\', '/').toLowerCase() : filePath
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

const WIN32_RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ .]*\.|$)/i

/** Cross-platform path safety check: enforces protocol visibility plus
 * Windows NTFS ADS (`:`), trailing `.`/` `, and reserved device names. */
export function isSafeWorkspacePath(relPath: string, strategy: PinnedRootStrategy): boolean {
  if (!relPath || !visibleWorkspacePath(relPath)) return false
  if (strategy !== 'win32') return true
  return relPath.split('/').every(
    segment => !segment.includes(':') && !/[. ]$/.test(segment) && !WIN32_RESERVED_DEVICE.test(segment),
  )
}

export function isSameWorkspacePath(left: string, right: string, strategy: PinnedRootStrategy): boolean {
  return normalizePath(left, strategy) === normalizePath(right, strategy)
}

function isContainedPath(rootCanonical: string, candidateCanonical: string, strategy: PinnedRootStrategy): boolean {
  const root = normalizePath(rootCanonical, strategy)
  const candidate = normalizePath(candidateCanonical, strategy)
  return candidate !== root && candidate.startsWith(root.endsWith('/') ? root : `${root}/`)
}

async function readLinuxMountId(handle: FileHandle): Promise<string> {
  const id = /^mnt_id:\s*(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8'))?.[1]
  if (!id) throw new CodingWorkspaceError('workspace_unsupported')
  return id
}

function sameDirIdentity(stat: BigIntStats, device: bigint, inode: bigint): boolean {
  return !stat.isSymbolicLink() && stat.isDirectory() && stat.dev === device && stat.ino === inode
}

/** Pin a workspace directory root using the OS-native containment strategy.
 * Linux uses /proc/self/fd + mnt_id; macOS/POSIX pins an O_DIRECTORY FD with
 * canonical realpath + (dev, ino) verification; Windows pins canonical realpath
 * + (dev, ino) with reparse-point rejection and case-insensitive root bounds. */
async function openPinnedWorkspaceRoot(worktreePath: string, options?: PinnedRootOptions): Promise<PinnedWorkspaceRoot> {
  const strategy = options?.strategy ?? defaultPinnedRootStrategy(options?.platform)
  const resolved = resolve(worktreePath)
  try {
    if (strategy === 'linux') {
      if (await realpath(resolved) !== resolved) throw unavailable()
      const handle = await open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat({ bigint: true })
        if (!stat.isDirectory()) throw unavailable()
        const id = await readLinuxMountId(handle)
        return {
          strategy, path: resolved, originalPath: resolved, handle, device: stat.dev, inode: stat.ino,
          mountId: id, gitPath: `/proc/self/fd/${handle.fd}`, close: () => handle.close(),
        }
      } catch (error) { await handle.close(); throw error }
    }
    const origStat = await lstat(resolved, { bigint: true })
    if (origStat.isSymbolicLink() || !origStat.isDirectory()) throw unavailable()
    const canonical = await realpath(resolved)
    if (strategy === 'posix') {
      const handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        const fdStat = await handle.stat({ bigint: true })
        if (!fdStat.isDirectory() || fdStat.dev !== origStat.dev || fdStat.ino !== origStat.ino) throw unavailable()
        return {
          strategy, path: canonical, originalPath: resolved, handle, device: fdStat.dev, inode: fdStat.ino,
          mountId: null, gitPath: canonical, close: () => handle.close(),
        }
      } catch (error) { await handle.close(); throw error }
    }
    const canonStat = await lstat(canonical, { bigint: true })
    if (!sameDirIdentity(canonStat, origStat.dev, origStat.ino)) throw unavailable()
    return {
      strategy, path: canonical, originalPath: resolved, handle: null, device: canonStat.dev, inode: canonStat.ino,
      mountId: null, gitPath: canonical, close: async () => {},
    }
  } catch (error) {
    if (error instanceof CodingWorkspaceError) throw error
    throw unavailable(error)
  }
}

/** Pin the authorized checkout for a parsed command. Caller owns root.close(). */
export async function openPinnedRoot(command: WorkspaceReadCommand, entry: JournalEntry | undefined, options?: PinnedRootOptions) {
  const { identity, expiresAt } = command
  const remaining = Date.parse(expiresAt) - Date.now()
  if (remaining <= 0) throw new CodingWorkspaceError('workspace_request_expired')
  if (!entry?.worktree || entry.assignment.runId !== identity.runId || entry.assignment.repoId !== identity.repoId
    || entry.assignment.deviceId !== identity.deviceId
    || remoteKey(entry.assignment.remoteUrl ?? entry.assignment.expectedRepoRemote ?? '') !== identity.repositoryKey) {
    throw unavailable()
  }
  const root = await openPinnedWorkspaceRoot(entry.worktree, options)
  return { command, entry, root, remaining }
}

/** Re-verify the pinned root has not been moved, swapped, or replaced by a symlink. */
export async function verifyPinnedRoot(root: PinnedWorkspaceRoot): Promise<void> {
  try {
    if (root.strategy === 'linux') {
      if (await realpath(root.gitPath) !== root.path) throw conflict()
      return
    }
    if (root.strategy === 'posix') {
      if (!root.handle) throw conflict()
      const fdStat = await root.handle.stat({ bigint: true })
      if (!fdStat.isDirectory() || fdStat.dev !== root.device || fdStat.ino !== root.inode) throw conflict()
    }
    const [origStat, canonStat, origReal, canonReal] = await Promise.all([
      lstat(root.originalPath, { bigint: true }), lstat(root.path, { bigint: true }),
      realpath(root.originalPath), realpath(root.path),
    ])
    if (!sameDirIdentity(origStat, root.device, root.inode) || !sameDirIdentity(canonStat, root.device, root.inode)) throw conflict()
    if (!isSameWorkspacePath(origReal, root.path, root.strategy) || !isSameWorkspacePath(canonReal, root.path, root.strategy)) throw conflict()
  } catch (cause) {
    if (cause instanceof CodingWorkspaceError) throw cause
    throw conflict(cause)
  }
}

async function verifyWalkedSegments(root: PinnedWorkspaceRoot, walked: readonly WalkedSegment[]): Promise<void> {
  for (const seg of walked) {
    const stat = await lstat(seg.fullPath, { bigint: true })
    if (stat.isSymbolicLink() || stat.dev !== seg.dev || stat.ino !== seg.ino) throw conflict()
    if (seg.directory ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1n)) throw conflict()
  }
  await verifyPinnedRoot(root)
}

async function safeFileLinux<T>(root: PinnedWorkspaceRoot, relPath: string, use: (file: FileHandle) => Promise<T>): Promise<T> {
  const handles: FileHandle[] = []
  try {
    let parent = root.handle!
    const parts = relPath.split('/')
    for (let index = 0; index < parts.length; index++) {
      const directory = index < parts.length - 1
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0)
      const handle = await open(`/proc/self/fd/${parent.fd}/${parts[index]}`, flags)
      handles.push(handle)
      const stat = await handle.stat({ bigint: true })
      if (stat.dev !== root.device || await readLinuxMountId(handle) !== root.mountId
        || (!directory && (!stat.isFile() || stat.nlink !== 1n))) {
        throw denied()
      }
      parent = handle
    }
    const selected = await realpath(`/proc/self/fd/${parent.fd}`)
    if (selected !== resolve(root.path, relPath) || await realpath(root.gitPath) !== root.path) throw denied()
    const result = await use(parent)
    try {
      if (await realpath(`/proc/self/fd/${parent.fd}`) !== selected
        || await realpath(resolve(root.path, relPath)) !== selected
        || await realpath(root.gitPath) !== root.path) {
        throw conflict()
      }
    } catch (postCause) {
      if (postCause instanceof CodingWorkspaceError) throw postCause
      throw conflict(postCause)
    }
    return result
  } catch (cause) {
    if (cause instanceof CodingWorkspaceError) throw cause
    throw denied(cause)
  } finally { await Promise.all(handles.map(handle => handle.close())) }
}

async function safeFileWalked<T>(root: PinnedWorkspaceRoot, relPath: string, use: (file: FileHandle) => Promise<T>): Promise<T> {
  let handle: FileHandle | undefined
  try {
    await verifyPinnedRoot(root)
    const parts = relPath.split('/')
    const walked: WalkedSegment[] = []
    let current = root.path
    for (let index = 0; index < parts.length; index++) {
      const directory = index < parts.length - 1
      current = join(current, parts[index]!)
      const stat = await lstat(current, { bigint: true })
      if (stat.isSymbolicLink() || stat.dev !== root.device) throw denied()
      if (directory ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1n)) throw denied()
      walked.push({ fullPath: current, dev: stat.dev, ino: stat.ino, directory })
    }
    const target = walked.at(-1)!
    const flags = root.strategy === 'posix' ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : constants.O_RDONLY
    handle = await open(target.fullPath, flags)
    const fdStat = await handle.stat({ bigint: true })
    if (!fdStat.isFile() || fdStat.nlink !== 1n || fdStat.dev !== target.dev || fdStat.ino !== target.ino) throw denied()
    const selected = await realpath(target.fullPath)
    const expected = join(root.path, ...parts)
    if (!isSameWorkspacePath(selected, expected, root.strategy) || !isContainedPath(root.path, selected, root.strategy)) throw denied()
    await verifyPinnedRoot(root)
    const result = await use(handle)
    try {
      const afterFd = await handle.stat({ bigint: true })
      if (!afterFd.isFile() || afterFd.nlink !== 1n || afterFd.dev !== target.dev || afterFd.ino !== target.ino) throw conflict()
      await verifyWalkedSegments(root, walked)
      const afterReal = await realpath(target.fullPath)
      if (!isSameWorkspacePath(afterReal, selected, root.strategy) || !isContainedPath(root.path, afterReal, root.strategy)) throw conflict()
    } catch (postCause) {
      if (postCause instanceof CodingWorkspaceError) throw postCause
      throw conflict(postCause)
    }
    return result
  } catch (cause) {
    if (cause instanceof CodingWorkspaceError) throw cause
    throw denied(cause)
  } finally { await handle?.close() }
}

/** Open a workspace-relative regular file strictly inside `root`, rejecting
 * symlinks, hardlinks, special files, cross-device links, and concurrent swaps. */
export async function safeFile<T>(root: PinnedWorkspaceRoot, relPath: string, use: (file: FileHandle) => Promise<T>): Promise<T> {
  if (!isSafeWorkspacePath(relPath, root.strategy)) throw denied()
  return root.strategy === 'linux' ? safeFileLinux(root, relPath, use) : safeFileWalked(root, relPath, use)
}

async function openLinuxParent(root: PinnedWorkspaceRoot, relPath: string, create: boolean) {
  const parts = relPath.split('/')
  const parents: FileHandle[] = []
  let parent = root.handle!
  try {
    for (let index = 0; index < parts.length - 1; index++) {
      const segment = `/proc/self/fd/${parent.fd}/${parts[index]}`
      if (create) await mkdir(segment, { recursive: true })
      const handle = await open(segment, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      parents.push(handle)
      const stat = await handle.stat({ bigint: true })
      if (stat.dev !== root.device || await readLinuxMountId(handle) !== root.mountId) throw denied()
      parent = handle
    }
    return { targetPath: `/proc/self/fd/${parent.fd}/${parts.at(-1)!}`, parents }
  } catch (error) {
    await Promise.all(parents.map(handle => handle.close()))
    if (error instanceof CodingWorkspaceError) throw error
    throw denied(error)
  }
}

async function walkOrCreateParent(root: PinnedWorkspaceRoot, relPath: string, create: boolean) {
  await verifyPinnedRoot(root)
  const parts = relPath.split('/')
  const walked: WalkedSegment[] = []
  let current = root.path
  try {
    for (let index = 0; index < parts.length - 1; index++) {
      current = join(current, parts[index]!)
      let stat = await lstat(current, { bigint: true }).catch((error: unknown) => (missing(error) ? null : Promise.reject(error)))
      if (!stat && create) {
        await verifyWalkedSegments(root, walked)
        await mkdir(current).catch((error: unknown) => {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') return
          throw error
        })
        stat = await lstat(current, { bigint: true })
      }
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== root.device) throw denied()
      const real = await realpath(current)
      if (!isContainedPath(root.path, real, root.strategy) || !isSameWorkspacePath(real, current, root.strategy)) throw denied()
      walked.push({ fullPath: current, dev: stat.dev, ino: stat.ino, directory: true })
    }
    return { targetPath: join(current, parts.at(-1)!), walked }
  } catch (error) {
    if (error instanceof CodingWorkspaceError) throw error
    throw denied(error)
  }
}

/** Whether every parent directory between the pinned root and `relPath` exists
 * as a real directory inside `root` without symlinks or mount crossings. */
export async function parentDirectoryExists(root: PinnedWorkspaceRoot, relPath: string): Promise<boolean> {
  if (!isSafeWorkspacePath(relPath, root.strategy)) return false
  if (root.strategy === 'linux') {
    let opened: Awaited<ReturnType<typeof openLinuxParent>> | undefined
    try { opened = await openLinuxParent(root, relPath, false); return true }
    catch (cause) { if (cause instanceof CodingWorkspaceError && cause.code === 'workspace_path_unavailable') return false; throw cause }
    finally { if (opened) await Promise.all(opened.parents.map(handle => handle.close())) }
  }
  try { await walkOrCreateParent(root, relPath, false); return true }
  catch (cause) { if (cause instanceof CodingWorkspaceError && cause.code === 'workspace_path_unavailable') return false; throw cause }
}

async function writeTargetHandle(
  root: PinnedWorkspaceRoot, targetPath: string, bytes: Buffer, executable: boolean,
  expectation: { fence?: string; createOnly?: boolean }, walked: readonly WalkedSegment[] | null,
) {
  let targetLstat: BigIntStats | null = null
  if (walked && !expectation.createOnly) {
    targetLstat = await lstat(targetPath, { bigint: true })
    if (targetLstat.isSymbolicLink() || !targetLstat.isFile() || targetLstat.nlink !== 1n || targetLstat.dev !== root.device) throw denied()
    if (expectation.fence && statFence(targetLstat) !== expectation.fence) throw conflict()
  } else if (walked && expectation.createOnly) {
    const existing = await lstat(targetPath, { bigint: true }).catch((error: unknown) => (missing(error) ? null : Promise.reject(error)))
    if (existing) throw denied()
  }
  const posixFlags = root.strategy === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
  const flags = constants.O_WRONLY | posixFlags | (expectation.createOnly ? constants.O_CREAT | constants.O_EXCL : 0)
  const target = await open(targetPath, flags, executable ? 0o755 : 0o644)
  try {
    const before = await target.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.dev !== root.device
      || (root.strategy === 'linux' && await readLinuxMountId(target) !== root.mountId)) throw denied()
    if (targetLstat && (before.dev !== targetLstat.dev || before.ino !== targetLstat.ino)) throw conflict()
    if (expectation.fence && statFence(before) !== expectation.fence) throw conflict()
    if (!expectation.createOnly && !expectation.fence) throw conflict()
    if (walked) {
      const targetReal = await realpath(targetPath)
      if (!isContainedPath(root.path, targetReal, root.strategy) || !isSameWorkspacePath(targetReal, targetPath, root.strategy)) throw conflict()
      await verifyWalkedSegments(root, walked)
    }
    await target.truncate(0)
    await target.write(bytes, 0, bytes.length, 0)
    await target.sync()
    if (Number((await target.stat({ bigint: true })).size) !== bytes.length) throw conflict()
    if (walked) await verifyWalkedSegments(root, walked)
    else await verifyPinnedRoot(root)
  } finally { await target.close() }
}

/** Write through the pinned root with CAS fence / O_EXCL protection. */
export async function writePinnedFile(
  root: PinnedWorkspaceRoot, relPath: string, bytes: Buffer, executable: boolean,
  expectation: { fence?: string; createOnly?: boolean },
): Promise<void> {
  if (!isSafeWorkspacePath(relPath, root.strategy)) throw denied()
  let linuxParents: FileHandle[] = []
  try {
    const opened = root.strategy === 'linux'
      ? await openLinuxParent(root, relPath, Boolean(expectation.createOnly))
      : await walkOrCreateParent(root, relPath, Boolean(expectation.createOnly))
    if ('parents' in opened) linuxParents = opened.parents
    await writeTargetHandle(root, opened.targetPath, bytes, executable, expectation, 'walked' in opened ? opened.walked : null)
  } catch (error) {
    if (error instanceof CodingWorkspaceError) throw error
    if (missing(error)) throw conflict(error)
    throw denied(error)
  } finally { await Promise.all(linuxParents.map(handle => handle.close())) }
}

/** Delete a single regular file inside `root` matching `expectedFence`. */
export async function deletePinnedFile(root: PinnedWorkspaceRoot, relPath: string, expectedFence?: string): Promise<void> {
  if (!isSafeWorkspacePath(relPath, root.strategy)) throw denied()
  let linuxParents: FileHandle[] = []
  try {
    const opened = root.strategy === 'linux'
      ? await openLinuxParent(root, relPath, false)
      : await walkOrCreateParent(root, relPath, false)
    if ('parents' in opened) linuxParents = opened.parents
    const stat = await lstat(opened.targetPath, { bigint: true }).catch((error: unknown) => (missing(error) ? null : Promise.reject(error)))
    if (!stat) { if (expectedFence !== undefined) throw conflict(); return }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.dev !== root.device) throw denied()
    if (expectedFence === undefined || statFence(stat) !== expectedFence) throw conflict()
    if ('walked' in opened) {
      const targetReal = await realpath(opened.targetPath)
      if (!isContainedPath(root.path, targetReal, root.strategy) || !isSameWorkspacePath(targetReal, opened.targetPath, root.strategy)) throw conflict()
      await verifyWalkedSegments(root, opened.walked)
    }
    await unlink(opened.targetPath)
    if ('walked' in opened) await verifyWalkedSegments(root, opened.walked)
    else await verifyPinnedRoot(root)
  } catch (error) {
    if (error instanceof CodingWorkspaceError) throw error
    if (missing(error)) throw conflict(error)
    throw denied(error)
  } finally { await Promise.all(linuxParents.map(handle => handle.close())) }
}
