import { DirectoryBackup } from '@cloudflare/sandbox'
import { TASK_WORKSPACE_PREFIX, TASK_WORKSPACE_SUFFIX } from '@mikka/protocol/task-workspace-storage'

const path = '/workspace'
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const checkpointId = value => typeof value === 'string' && value.length === 36 && uuid.test(value)

// The task DO owns the manifest. The SDK gateway has an R2 binding scoped
// to a single archive for each operation. The VM never receives an R2 key.
export class TaskWorkspace {
  #manifestKey
  #prefix

  // A Thread ID may only come from a pinned operation inside the Worker.
  // Existing grants do not supply it; omission keeps the historical layout.
  constructor(ctx, bucket, threadId) {
    if (threadId !== undefined && !checkpointId(threadId)) throw Error('Invalid Thread checkpoint scope')
    const taskPrefix = TASK_WORKSPACE_PREFIX + ctx.id.toString() + '/'
    this.#manifestKey = threadId === undefined ? 'checkpoint' : 'checkpoint:thread:v1:' + threadId
    this.#prefix = threadId === undefined ? taskPrefix : taskPrefix + 'threads/v1/' + threadId + '/'
    this.storage = ctx.storage
    this.bucket = bucket
    this.backups = new DirectoryBackup(ctx.container, ctx.exports.DirectoryBackupGateway, {
      binding: 'WORKSPACES', prefix: this.#prefix,
    })
  }

  readCheckpoint() { return this.storage.get(this.#manifestKey) }

  async restore() {
    const prior = await this.readCheckpoint()
    if (!prior) return false
    await this.backups.restore(prior, { dir: path, signal: AbortSignal.timeout(55_000) })
    return true
  }

  // The caller fences new work and establishes a writer-free safe point.
  async checkpoint() {
    const saved = await this.backups.backup({
      dir: path, signal: AbortSignal.timeout(55_000),
      // Native CLI login, Git credentials and other platform secrets live in
      // the runtime home outside this directory. Do not archive repository-
      // local credential stores or transient filesystem sockets either.
      exclude: ['.git/credentials', '.git-credentials', '.netrc'],
    })
    await this.storage.put(this.#manifestKey, saved)
    return { id: saved.id, bytes: saved.size, sha256: saved.sha256 }
  }

  // A crash between upload and manifest commit can leave an orphan, even
  // before the first checkpoint. Sweep only direct archives of this scope.
  async prune() {
    const saved = await this.readCheckpoint()
    const prefix = this.#prefix
    const keep = saved && prefix + saved.id + TASK_WORKSPACE_SUFFIX
    let cursor
    do {
      const page = await this.bucket.list({ prefix, delimiter: '/', cursor, limit: 100 })
      const obsolete = page.objects.map(o => o.key).filter(key =>
        key !== keep && key.startsWith(prefix) && key.endsWith(TASK_WORKSPACE_SUFFIX) &&
        checkpointId(key.slice(prefix.length, -TASK_WORKSPACE_SUFFIX.length)))
      if (obsolete.length) await this.bucket.delete(obsolete)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
}
