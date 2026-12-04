'use client'

import * as Y from 'yjs'
import { exchangeDocument } from '@/app/actions/collaboration'
import { nextSyncSnapshot, type SyncSnapshot } from '@/lib/document-sync-snapshot'

function encode(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  return btoa(binary)
}
function decode(value: string) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0))
}

export class DocumentSync {
  readonly doc = new Y.Doc()
  private id: string | undefined
  private seed: string
  private version = 0
  private acknowledged = 0
  /** The stored version from the last answer; an invalidation read sends only this. */
  private known: string | undefined
  private flight: ReturnType<typeof exchangeDocument> | undefined
  private listeners = new Set<() => void>()
  private snapshot: SyncSnapshot
  constructor(id: string | undefined, seed: Uint8Array) {
    this.id = id
    this.seed = encode(seed)
    this.snapshot = { ready: !id, pending: false, error: false, syncing: false }
    if (!id) Y.applyUpdate(this.doc, seed, 'server')
    this.doc.on('update', (_update, origin) => {
      if (origin === 'server') return
      this.version++
      this.publish({ pending: true })
    })
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  getSnapshot = () => this.snapshot
  private publish(patch: Partial<SyncSnapshot>) {
    // A paragraph split writes Yjs twice (the edit, then y-sync's position migration).
    // Notifying React when pending/ready/error/syncing did not change makes useEditor
    // call setOptions, which writes Yjs again, until React hits its update limit.
    const next = nextSyncSnapshot(this.snapshot, patch)
    if (!next) return
    this.snapshot = next
    this.listeners.forEach(listener => listener())
  }
  /** A failed save leaves callbacks attached to the same local Yjs version for the existing retry. */
  afterAcknowledged = (saved: () => void) => {
    const target = this.version
    if (target <= this.acknowledged) { saved(); return }
    const stop = this.subscribe(() => {
      if (this.acknowledged < target) return
      stop()
      saved()
    })
  }
  async exchange(id = this.id) {
    if (!id) return
    if (this.flight) { await this.flight; return }
    this.id = id
    const sentVersion = this.version
    const initialized = this.snapshot.ready
    // Local edits, or no version to compare yet, upload the whole state; otherwise the server compares versions only.
    const upload = initialized && (sentVersion !== this.acknowledged || !this.known)
    const vector = encode(Y.encodeStateVector(this.doc))
    const update = upload ? encode(Y.encodeStateAsUpdate(this.doc)) : undefined
    await this.runExchange({ id, seed: this.seed, vector, update, known: upload ? undefined : this.known }, sentVersion)
  }
  async restoreVersion(versionId: string, revision: number) {
    if (this.flight) await this.flight
    const id = this.id
    const documentVersion = this.known
    if (this.flight || !id || !documentVersion || this.snapshot.pending) return
    const vector = encode(Y.encodeStateVector(this.doc))
    const result = await this.runExchange({ id, vector, restore: { versionId, revision, documentVersion } }, this.version)
    return result.restored?.issue
  }
  /** Recheck the server document without uploading or acknowledging local changes. */
  async refresh() {
    if (this.flight) await this.flight
    if (this.flight || !this.id || !this.known) return
    const vector = encode(Y.encodeStateVector(this.doc))
    await this.runExchange({ id: this.id, vector, known: this.known }, this.acknowledged)
  }
  private runExchange(input: Parameters<typeof exchangeDocument>[0], sentVersion: number) {
    this.publish({ syncing: true })
    this.flight = (async () => {
      try {
        const result = await exchangeDocument(input)
        if (input.restore && (result.restored?.versionId !== input.restore.versionId || result.restored.issue.id !== input.id || result.restored.issue.revision !== input.restore.revision + 1 || !result.update)) {
          throw new Error('documentRestoreUnconfirmed')
        }
        if (result.update) Y.applyUpdate(this.doc, decode(result.update), 'server')
        this.known = result.version
        this.acknowledged = sentVersion
        this.publish({ ready: true, pending: this.version !== this.acknowledged, error: false, workspaceId: result.workspaceId })
        return result
      } catch (error) {
        if (!input.restore) this.publish({ error: true })
        throw error
      } finally {
        this.flight = undefined
        this.publish({ syncing: false })
      }
    })()
    return this.flight
  }
  async flush(id = this.id) {
    if (!id) return
    if (this.flight) await this.flight
    await this.exchange(id)
    // Edits made during a request must be acknowledged before taking a version snapshot.
    if (this.version !== this.acknowledged) await this.exchange(id)
    if (this.version !== this.acknowledged) throw new Error('documentPending')
  }
  destroy() {
    this.listeners.clear()
    this.doc.destroy()
  }
}
