import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pool } from '../lib/db'
import { readThreadUploads } from '../lib/cloud-computer/thread-uploads'
import { getThreadMachineDetail } from '../lib/thread-workspace'
import { seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

async function setup() {
  const userId = await seedUser(pool, 'thread-workspace')
  const ws = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
  const agent = await seedAgent(pool, userId)
  const issue = await seedIssue(pool, userId, ws.id)
  const runId = await seedRun(pool, { userId, agentId: agent, workspaceId: ws.id, issueId: issue })
  return { userId, workspaceId: ws.id, agentId: agent, runId }
}

async function seedUpload(runId: string, userId: string, name = 'spec.bin') {
  const id = randomUUID()
  await pool.query(
    `INSERT INTO chat_attachments (id,"userId","runId",name,"mediaType",size,state,sha256,"storageKey","usedAt")
     VALUES ($1,$2,$3,$4,'application/octet-stream',1024,'ready',$5,$6,now())`,
    [id, userId, runId, name, 'a'.repeat(64), `chat/${id}`])
  return id
}

test('only the owner in the selected workspace can read ready uploads and download URLs for a run', async () => {
  const { userId, workspaceId, agentId, runId } = await setup()
  const id = await seedUpload(runId, userId)
  const otherRun = await seedRun(pool, { userId, workspaceId, agentId })
  await seedUpload(otherRun, userId, 'other.bin')
  const other = await setup()
  const uploading = randomUUID()
  await pool.query(`INSERT INTO chat_attachments (id,"userId","runId",name,"mediaType",size) VALUES ($1,$2,$3,'draft.bin','application/octet-stream',10)`, [uploading, userId, runId])
  const removed = randomUUID()
  await pool.query(`INSERT INTO chat_attachments (id,"userId","runId",name,"mediaType",size,state,sha256,"storageKey","removedAt") VALUES ($1,$2,$3,'gone.bin','application/octet-stream',10,'ready',$4,$5,now())`, [removed, userId, runId, 'b'.repeat(64), `chat/${removed}`])
  const { uploads } = await readThreadUploads(pool, { userId, workspaceId }, runId)
  assert.deepEqual(uploads.map(file => file.id), [id])
  assert.ok(uploads[0]!.downloadUrl.endsWith('/api/chat/attachments/' + id + '?download'))
  await assert.rejects(readThreadUploads(pool, { userId: other.userId, workspaceId }, runId), { status: 404 })
  await assert.rejects(readThreadUploads(pool, { userId, workspaceId: other.workspaceId }, runId), { status: 404 })
})

test('getThreadMachineDetail returns the machine row for the owner', async () => {
  const { userId, workspaceId, runId } = await setup()
  await pool.query(
    `INSERT INTO thread_machines ("runId","workspaceId","ownerId","sandboxId","snapshotId","operationId",state)
     VALUES ($1,$2,$3,$4,$5,$6,'running')`,
    [runId, workspaceId, userId, 'sandbox-1', 'snap-1', randomUUID()])
  const detail = await getThreadMachineDetail(pool, userId, workspaceId, runId)
  assert.equal(detail?.state, 'running')
  assert.equal(detail?.spec.sandboxId, 'sandbox-1')
  assert.equal(detail?.spec.snapshotId, 'snap-1')
  assert.ok(detail?.metrics.createdAt)
  const outsider = await seedUser(pool, 'thread-workspace-out3')
  assert.equal(await getThreadMachineDetail(pool, outsider, workspaceId, runId), null)
  // No machine at all -> null, never an error.
  const { userId: u2, workspaceId: w2, runId: r2 } = await setup()
  assert.equal(await getThreadMachineDetail(pool, u2, w2, r2), null)
})
