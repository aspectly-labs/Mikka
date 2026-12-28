import { seedFixtureWorkspace } from './helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { withActivitySession } from './fixtures/activity-runtime.mjs'

test('chat history excludes superseded turns and stays private to the current Bot owner and workspace', { skip: !disposableDatabase() }, async t => {
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { priorHistory } = await import('../lib/eve/history')
  const { coordinatorHistory } = await import('../app/actions/coordinator')
  const owner = `history-owner-${randomUUID()}`, member = `history-member-${randomUUID()}`, stranger = `history-stranger-${randomUUID()}`
  const team = randomUUID(), home = randomUUID(), strangerHome = randomUUID()
  const bot = randomUUID(), homeBot = randomUUID(), memberBot = randomUUID()
  for (const id of [owner, member, stranger]) await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,false,now(),now())', [id, `${id}@example.invalid`])
  await seedFixtureWorkspace(workspacePool, owner, 'team', team)
  await seedFixtureWorkspace(workspacePool, owner, 'personal', home)
  await seedFixtureWorkspace(workspacePool, stranger, 'personal', strangerHome)
  await workspacePool.query(`insert into mikka_workspace_members("workspaceId","userId",name,email,role,status) values($1,$2,$2,$3,'member','active')`, [team, member, `${member}@example.invalid`])
  for (const [id, userId, workspaceId] of [[bot, owner, team], [homeBot, owner, home], [memberBot, member, team]]) await pool.query('insert into bots(id,"ownerId","workspaceId",name) values($1,$2,$3,\'Chat history\')', [id, userId, workspaceId])
  t.after(async () => {
    await pool.query('delete from bots where id = any($1::uuid[])', [[bot, homeBot, memberBot]])
  })

  const revision = randomUUID()
  const messages = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'old response', mikkaSuperseded: revision },
    { role: 'user', content: 'old request', mikkaSuperseded: revision },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'current' }] },
  ]
  for (const [index, message] of messages.entries()) {
    await pool.query('INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,$3,$4,$5)',
      [randomUUID(), owner, bot, index + 1, JSON.stringify(message)])
  }

  const read = (userId: string, workspaceId: string, botId: string) =>
    withActivitySession(userId, () => coordinatorHistory(botId, messages.length), workspaceId)
  const history = await read(owner, team, bot)
  assert.deepEqual(history.items.map(item => item.text), ['first', 'current'])
  const replay = await priorHistory({ ownerId: owner, botId: bot, workspaceId: team, surface: 'web' })
  assert.deepEqual(replay.map(row => row.text), ['first', 'current'])
  assert.deepEqual((await read(owner, home, homeBot)).items, [])
  for (const [userId, workspace, target] of [[stranger, strangerHome, bot], [member, team, bot], [owner, home, bot], [owner, team, memberBot]]) {
    await assert.rejects(read(userId, workspace, target), { code: 'botNotFound' })
  }
})
