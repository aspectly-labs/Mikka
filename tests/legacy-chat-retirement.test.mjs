import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import test from 'node:test'
import { sessionPreview } from '../lib/agent-history.ts'
import { webUrlSchema } from '../lib/search/url-schema.ts'
const source = path => readFile(new URL('../' + path, import.meta.url), 'utf8')

test('Retired chat and image routes are removed from app/api/agent', async () => {
  await assert.rejects(access(new URL('../app/api/agent/route.ts', import.meta.url)), { code: 'ENOENT' })
  await assert.rejects(access(new URL('../app/api/agent/images/route.ts', import.meta.url)), { code: 'ENOENT' })
})

test('Owner-scoped history stays readable; generation write helpers are retired and schema retained', async () => {
  const store = await source('lib/agent-store.ts')
  assert.match(store, /export async function getAgentHistory/)
  assert.match(store, /eq\(agentSessions.userId, userId\)/)
  assert.match(store, /eq\(agentTurns.userId, userId\)/)
  // The owner-only legacy archive's 100-row list must not run two identical
  // correlated turn scans or pair fields from different turns on a time tie.
  assert.equal((store.match(/from "agent_turns" t/g) ?? []).length, 1)
  assert.match(store, /order by t\."createdAt" desc, t\."id" desc limit 1/)
  assert.match(store, /sessionPreview\(latestTurn\?\.completion, latestTurn\?\.prompt\)/)
  assert.doesNotMatch(store, /beginAgentTurn|saveAgentTurn|\.insert\(|\.update\(|\.delete\(/)
  const schemaBarrel = await source('lib/db/schema.ts')
  assert.match(schemaBarrel, /export \* from '\.\/schema\/core\.ts'/)
  const coreSchema = await source('lib/db/schema/core.ts')
  assert.match(coreSchema, /pgTable\('agent_sessions'/)
  assert.match(coreSchema, /pgTable\('agent_turns'/)
  assert.equal(sessionPreview('root = TextContent("Existing saved message")', 'question'), 'Existing saved message')
  assert.match(await source('app/api/agent/sessions/route.ts'), /getAgentHistory\(session.user.id/)
})

test('Public HTTPS scrape boundary rejects literals, credentials, local names and non-HTTPS', () => {
  for (const value of ['http://site.org', 'https://127.0.0.1', 'https://2130706433', 'https://[::1]', 'https://user:secret@site.org', 'https://x.internal', 'https://x.local.', 'https://site.org:8080']) assert.equal(webUrlSchema.safeParse(value).success, false, value)
  assert.equal(webUrlSchema.safeParse('https://www.iana.org/help/example-domains').success, true)
})
