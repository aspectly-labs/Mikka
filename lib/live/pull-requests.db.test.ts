import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { requireDisposableDatabaseUrl } from '../../tests/support/drop-test-database'
import { openLiveInvalidationFixture } from '../../tests/support/live-runtime'
import { seedTeam } from '../../tests/support/workspace-admin-db'

const url = requireDisposableDatabaseUrl('REQUIRE_DB=1 needs PostgreSQL')

const pr = 'https://github.com/o/r/pull/7'
const event = (state: 'open' | 'closed' = 'closed', merged = true) => ({
  repository: { full_name: 'o/r' },
  pull_request: { number: 7, html_url: pr, title: 'Fix the login page', state, draft: false, merged_at: merged ? '2026-11-05T00:00:00Z' : null },
})

const content = JSON.stringify({ type: 'doc', attrs: { mikka: { pullRequests: [{ url: pr, state: 'open' }] } }, content: [] })

test('the PR status key reaches each delivered task\'s audience, after the real GitHub webhook writer commits', { skip: !url }, async t => {
  const fixture = await openLiveInvalidationFixture(t, {
    url: url!,
    prefix: 'pr_live',
    eventKind: 'pull_request_status',
    secret: 'isolated-pull-request-secret',
  })
  const { database, scope, sent, unexpected, drain, registerChannel } = fixture
  const home = randomUUID(), team = randomUUID(), personalTask = randomUUID(), teamTask = randomUUID(), unrelated = randomUUID()
  const label = (id: string) => ({ [home]: 'home', [team]: 'team', [personalTask]: 'personalTask', [teamTask]: 'teamTask', [unrelated]: 'unrelated' })[id] ?? id
  const deliveries = async () => { await drain(); return sent.splice(0).map(value => `${value.scope.ownerId}@${label(value.scope.workspaceId)}:${value.events.map(event => `${event.kind}:${label(event.id)}`).join(',')}`).sort() }
  try {
    for (const userId of ['owner', 'peer']) {
      await database.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$1||'@pr.example.invalid',true,now(),now())`, [userId])
      for (const workspaceId of [home, team]) registerChannel({ ownerId: userId, workspaceId })
    }
    await database.query(`INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES ($1,'owner','Home','personal'),($2,'owner','Team','team')`, [home, team])
    for (const [workspace, userId] of [[home, 'owner'], [team, 'owner'], [team, 'peer']]) {
      await database.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$2,'member','active')`, [workspace, userId])
    }
    const agent = randomUUID()
    await database.query(`INSERT INTO agents (id,"userId",name,harness) VALUES ($1,'owner','Coder','codex')`, [agent])
    // A personal task and a team task the PR was delivered on; a third task names the PR but has no delivery.
    await database.query(`INSERT INTO issues (id,"userId",title,content,status,priority,scope,"workspaceId") VALUES ($1,'owner','Personal',$4,'review','normal','personal',$5),($2,'owner','Team',$4,'review','normal','workspace',$6),($3,'owner','Unrelated',$4,'todo','normal','personal',$5)`, [personalTask, teamTask, unrelated, content, home, team])
    const grouping = await seedTeam(database, team, 'owner')
    await database.query(`INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES ($1,$2,$3,'owner')`, [teamTask, grouping.id, team])
    for (const issueId of [personalTask, teamTask]) {
      const run = randomUUID()
      await database.query(`INSERT INTO agent_runs (id,"userId","issueId","agentId",status,prompt) VALUES ($1,'owner',$2,$3,'succeeded','Fix it')`, [run, issueId, agent])
      await database.query(`INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest") VALUES ($1,'owner',$2,'https://github.com/o/r','o/r','published',$3)`, [run, issueId, JSON.stringify({ url: pr, state: 'open' })])
    }
    const { refreshPublishedPullRequest } = await import('../github/publication-webhook')

    await t.test('a merged PR reaches the owner\'s home for the personal task and every team member for the team task', async () => {
      await scope.run(() => refreshPublishedPullRequest('pull_request', event(), database))
      assert.deepEqual(await deliveries(), ['owner@home:pull_request_status:personalTask', 'owner@team:pull_request_status:teamTask', 'peer@team:pull_request_status:teamTask'])
      const { rows } = await database.query(`SELECT "pullRequest"->>'state' AS state FROM run_publications`)
      assert.deepEqual(rows.map(row => row.state), ['merged', 'merged'])
    })

    await t.test('another event type or another PR sends nothing', async () => {
      await scope.run(() => refreshPublishedPullRequest('issues', event(), database))
      await scope.run(() => refreshPublishedPullRequest('pull_request', { ...event(), pull_request: { ...event().pull_request, number: 8, html_url: 'https://github.com/o/r/pull/8' } }, database))
      assert.deepEqual(await deliveries(), [])
    })

    await t.test('a write that fails sends nothing; a deleted task and a removed member are not told', async () => {
      await database.query(`CREATE FUNCTION reject_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'publication rejected'; END $$`)
      await database.query(`CREATE TRIGGER reject_publication BEFORE UPDATE ON run_publications FOR EACH ROW EXECUTE FUNCTION reject_publication()`)
      try {
        await assert.rejects(scope.run(() => refreshPublishedPullRequest('pull_request', event('open', false), database)), /publication rejected/)
        assert.deepEqual(await deliveries(), [], 'nothing committed: no key')
      } finally {
        await database.query('DROP TRIGGER reject_publication ON run_publications')
        await database.query('DROP FUNCTION reject_publication()')
      }
      await database.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka,deletedAt}','"2026-11-05T00:00:00Z"') WHERE id=$1`, [personalTask])
      await database.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"='peer'`, [team])
      await scope.run(() => refreshPublishedPullRequest('pull_request', event('open', false), database))
      assert.deepEqual(await deliveries(), ['owner@team:pull_request_status:teamTask'])
      assert.deepEqual(unexpected, [])
    })
  } finally {
    await fixture.close()
  }
})
