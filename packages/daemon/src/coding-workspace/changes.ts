import { hash } from 'node:crypto'
import { diffFileVersionMaterial, type DiffFileMetadata, type DiffRevision } from '@mikka/protocol/coding-workspace-review'

export type ObjectFile = { path: string; blob: string | null; mode: string; size: number | null; binary?: boolean; workingVersion?: string;
  rawBlob?: string; rawSize?: number; unavailableReason?: DiffFileMetadata['unavailableReason'] }
type Revision = Omit<DiffRevision, 'version'>

export function versionedRevision<T extends Revision>(revision: T, files: DiffFileMetadata[]) {
  const { source, baseSha, headSha, treeSha } = revision
  return { ...revision, version: hash('sha256', JSON.stringify([source, baseSha, headSha, treeSha, files.map(file => file.fileVersion)])) }
}

export function diffFiles(repoId: string, revision: Revision, old: ReadonlyMap<string, ObjectFile>, next: ReadonlyMap<string, ObjectFile>): DiffFileMetadata[] {
  // Each changed path keeps its original entry, or undefined for an addition.
  const changes = new Map<string, ObjectFile | undefined>()
  const unique = new Map<string, ObjectFile | null>()
  for (const file of old.values()) {
    if (next.has(file.path)) continue
    changes.set(file.path, file)
    if (!file.blob) continue
    const key = `${file.mode}:${file.blob}`
    unique.set(key, unique.has(key) ? null : file)
  }

  // Keep same-path edits. Only the first new path in acquisition order may
  // claim an exact, unambiguous move. Sort for review after pairing.
  for (const file of next.values()) {
    let before = old.get(file.path)
    if (before) {
      if (file.blob !== null && before.blob === file.blob && before.mode === file.mode) continue
    } else if (file.blob) {
      const match = unique.get(`${file.mode}:${file.blob}`)
      if (match && changes.delete(match.path)) before = match
    }
    changes.set(file.path, before)
  }

  // Revision hashes require UTF-16 code unit order across daemon locales.
  const paths = [...changes.keys()].sort((a, b) => {
    if (a === b) return 0
    return a < b ? -1 : 1
  })
  return paths.map(path => {
    const before = changes.get(path), after = next.get(path)
    const previousPath = before && before.path !== path ? before.path : null
    const unavailableReason = after?.unavailableReason ?? before?.unavailableReason
    const status: DiffFileMetadata['status'] = unavailableReason || after?.mode === '000000' ? 'unavailable'
      : !before ? 'added' : !after ? 'deleted' : previousPath ? 'renamed' : 'modified'
    const file = { path, previousPath, status, oldBlob: before?.blob ?? null, newBlob: after?.blob ?? null,
      oldMode: before?.mode ?? null, newMode: after?.mode ?? null, oldSize: before?.size ?? null, newSize: after?.size ?? null,
      ...(after?.workingVersion ? { workingVersion: after.workingVersion } : {}),
      ...(after?.rawBlob ? { rawBlob: after.rawBlob, rawSize: after.rawSize } : {}),
      ...(unavailableReason ? { unavailableReason } : {}) }
    return { ...file, binary: after?.binary ?? false, additions: 0, deletions: 0,
      fileVersion: hash('sha256', diffFileVersionMaterial(repoId, revision, file)) }
  })
}
