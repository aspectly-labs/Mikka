import { isUtf8 } from 'node:buffer'
import { gunzipSync, gzipSync } from 'node:zlib'
import { visibleWorkspacePath } from '@mikka/protocol/coding-workspace-common'
import { RUN_CHECKPOINT_TURN_MAX_BYTES, RUN_CHECKPOINT_TURN_MAX_INFLATED, type RunCheckpoint } from '@mikka/protocol/device'
import { runRepositoryChanges, type RunRepositoryFileStatus } from '@mikka/protocol/run'
import type { Masker } from './secrets/mask'
import { parseUnifiedDiff, type ThreadChangesResult } from './thread-changes'

export type TurnCounts = { state: 'ready'; additions: number; deletions: number }
export type TurnSummary = (TurnCounts & { files: string[] }) | { state: 'none' } | { state: 'tooLarge' }
type Upload = { patch: Buffer | null; summary: TurnSummary | null }
const unavailable: Upload = { patch: null, summary: null }
const oversized: Upload = { patch: null, summary: { state: 'tooLarge' } }

function canDisplay(path: string) {
  return path.length > 0 && path.length <= 1000 && visibleWorkspacePath(path)
}

function inflate(patch: Buffer) {
  try {
    return gunzipSync(patch, { maxOutputLength: RUN_CHECKPOINT_TURN_MAX_INFLATED })
  } catch (error) {
    // A malformed optional preview cannot invalidate a portable recovery snapshot.
    return (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'tooLarge' : null
  }
}

/** Recovery spans the whole thread. This optional, separately masked patch
 * starts at the tree just before the turn. Never substitute one for the other. */
export function prepareTurnPatch(turn: RunCheckpoint['turn'], mask: Masker): Upload {
  if (!turn) return unavailable
  if (turn.state === 'tooLarge') return oversized
  const source = Buffer.from(turn.patch, 'base64')
  if (source.length > RUN_CHECKPOINT_TURN_MAX_BYTES) return oversized
  const raw = inflate(source)
  if (raw === 'tooLarge') return oversized
  if (!raw || !isUtf8(raw) || raw.includes(0)) return unavailable
  if (raw.length === 0) return { patch: null, summary: { state: 'none' } }
  const text = mask(raw.toString('utf8'))
  // Bound the expanded line model as well as the wire bytes.
  if (Buffer.byteLength(text) > RUN_CHECKPOINT_TURN_MAX_INFLATED || /^(?:diff --git |@@ ).{8192}/m.test(text)) return oversized
  let lines = 0
  for (let i = 0; i < text.length; i++) if (text[i] === '\n' && ++lines > 50_000) return oversized
  const diff = parseUnifiedDiff(text)
  if (!diff.files.length || !text.startsWith('diff --git ')) return unavailable
  if (diff.files.length > 5000) return oversized
  const paths = new Set<string>()
  for (const { path, previousPath } of diff.files) {
    if (!canDisplay(path) || (previousPath !== null && !canDisplay(previousPath)) || paths.has(path)) return unavailable
    paths.add(path)
  }
  const patch = gzipSync(text)
  if (patch.length > RUN_CHECKPOINT_TURN_MAX_BYTES) return oversized
  return { patch, summary: { state: 'ready', files: [...paths], additions: diff.additions, deletions: diff.deletions } }
}

export function readTurnPatch(patch: Buffer | null | undefined): ThreadChangesResult {
  if (!patch) return { state: 'none' }
  const raw = inflate(patch)
  if (raw === 'tooLarge') return { state: 'tooLarge' }
  if (!raw || !isUtf8(raw)) return { state: 'none' }
  const changes = parseUnifiedDiff(raw.toString('utf8'))
  if (!changes.files.length || changes.files.some(file => !canDisplay(file.path) ||
    (file.previousPath !== null && !canDisplay(file.previousPath)))) return { state: 'none' }
  return { state: 'ready', changes }
}

/** Freeze the file list and counts together with the terminal reply. An
 * empty diff overrides stale paths. Reports alone never enable a diff. */
export function turnFiles(summary: TurnSummary | null, reported: string[]) {
  if (summary?.state === 'ready') {
    const { files, ...counts } = summary
    return { filesChanged: files, turnSummary: counts }
  }
  const filesChanged = summary?.state === 'none' ? [] : [...new Set(reported.filter(canDisplay))]
  return { filesChanged, turnSummary: filesChanged.length ? { state: summary?.state ?? 'reported' } : undefined }
}

export type ScopedTouchedFile = {
  repositoryKey: string
  path: string
  status: RunRepositoryFileStatus
  committed: false
}

export type ScopedRepositoryChanges = {
  files: ScopedTouchedFile[]
  unavailable: string[]
}

function normalizeUnavailableRepository(keys: readonly string[], name: string): string | null {
  if (keys.includes(name)) return name
  const githubKey = 'v2/github.com/' + name
  if (keys.includes(githubKey)) return githubKey
  if (name === 'thread repositories') return name
  return null
}

/** A bare path must never become a file in a different repository. Match
 * only complete owner/repo prefixes from the execution's frozen selection. */
export function scopedTurnFiles(keys: string[], reported: unknown): ScopedTouchedFile[] | null {
  if (!Array.isArray(reported)) return null
  const files: ScopedTouchedFile[] = []
  for (const name of reported) {
    if (typeof name !== 'string' || !canDisplay(name)) return null
    const [owner, repo, ...parts] = name.split('/')
    const repositoryKey = 'v2/github.com/' + owner + '/' + repo
    const path = parts.join('/')
    if (!keys.includes(repositoryKey) || !canDisplay(path)) return null
    files.push({ repositoryKey, path, status: 'modified', committed: false })
  }
  return files
}

/** Reads structured per-repository changes preserving exact git statuses and
 * partial read failures. Falls back to legacy filesChanged + knownIssues only
 * when repositoryChanges is absent. */
export function scopedRepositoryChanges(
  keys: string[],
  repositoryChanges: unknown,
  legacyFilesChanged: unknown,
  knownIssues?: unknown,
): ScopedRepositoryChanges | null {
  if (repositoryChanges !== null && repositoryChanges !== undefined) {
    const parsed = runRepositoryChanges.safeParse(repositoryChanges)
    if (!parsed.success) return null
    const files: ScopedTouchedFile[] = []
    for (const file of parsed.data.files) {
      if (!keys.includes(file.repositoryKey) || !canDisplay(file.path)) return null
      files.push({ repositoryKey: file.repositoryKey, path: file.path, status: file.status, committed: false })
    }
    const unavailableRepos: string[] = []
    for (const name of parsed.data.unavailable ?? []) {
      const normalized = normalizeUnavailableRepository(keys, name)
      if (!normalized) return null
      if (!unavailableRepos.includes(normalized)) unavailableRepos.push(normalized)
    }
    return { files, unavailable: unavailableRepos }
  }
  const files = scopedTurnFiles(keys, legacyFilesChanged)
  if (!files) return null
  const unavailableRepos: string[] = []
  if (Array.isArray(knownIssues)) {
    for (const issue of knownIssues) {
      if (typeof issue !== 'string' || !issue.startsWith('File changes unavailable for ')) continue
      const normalized = normalizeUnavailableRepository(keys, issue.slice('File changes unavailable for '.length))
      if (normalized && !unavailableRepos.includes(normalized)) unavailableRepos.push(normalized)
    }
  }
  return { files, unavailable: unavailableRepos }
}
