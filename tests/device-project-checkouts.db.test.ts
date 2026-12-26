import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedProject, seedTeam, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('device_project_checkouts migration retains cascading purge on owned device removal after HTTP route retirement', { skip: !dbUrl }, async t => {
  const database = new Pool({ connectionString: dbUrl })
  const { removeOwnedDevice } = await import('../lib/device-removal')
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(async () => { await Promise.all([database.end(), pool.end(), workspacePool.end()]) })

  const adminId = await seedUser(database, 'checkout-admin')
  const memberId = await seedUser(database, 'checkout-member')
  const { id: workspaceId } = await seedWorkspace(database, adminId, [
    { userId: adminId, role: 'admin' },
    { userId: memberId, role: 'member' },
  ])
  const team = await seedTeam(database, workspaceId, adminId)
  const projectId = await seedProject(database, adminId, [{ teamId: team.id, workspaceId }])
  const deviceId = randomUUID()
  await database.query('insert into devices(id,"ownerId",name,kind) values($1,$2,$3,$4)', [deviceId, memberId, 'Fixture device', 'local'])
  await database.query(
    'insert into device_project_checkouts("ownerId","deviceId","workspaceId","projectId",root) values($1,$2,$3,$4,$5)',
    [memberId, deviceId, workspaceId, projectId, '/example/one'],
  )
  assert.equal((await database.query('select 1 from device_project_checkouts where "deviceId"=$1', [deviceId])).rowCount, 1)

  await removeOwnedDevice(memberId, deviceId)
  assert.equal((await database.query('select 1 from device_project_checkouts where "deviceId"=$1', [deviceId])).rowCount, 0)
  assert.equal((await database.query('select 1 from device_repos where "deviceId"=$1', [deviceId])).rowCount, 0)
})
