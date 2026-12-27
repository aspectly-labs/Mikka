import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const ROOT = new URL('../../', import.meta.url)

test('Stage 3 anti-cascade-delete contract: agent_runs.issueId uses ON DELETE SET NULL in schema and migration', () => {
  const schema = readFileSync(new URL('lib/db/schema.ts', ROOT), 'utf8')
  const agentRunsSection = schema.slice(schema.indexOf("export const agentRuns = pgTable('agent_runs'"))
  const issueIdLine = agentRunsSection.split('\n').find(line => line.includes("issueId: uuid('issueId')"))
  assert.ok(issueIdLine, 'agentRuns.issueId column must exist in lib/db/schema.ts')
  assert.match(issueIdLine, /onDelete:\s*'set null'/)
  assert.doesNotMatch(issueIdLine, /onDelete:\s*'cascade'/)

  const migration = readFileSync(
    new URL('drizzle/20261207000058_agent_runs_issue_on_delete_set_null.sql', ROOT),
    'utf8',
  )
  assert.match(migration, /--\s*migrate:\s*reviewed-data\s+#4224\b/)
  assert.match(migration, /DROP CONSTRAINT IF EXISTS "agent_runs_issueId_fkey"/)
  assert.match(migration, /FOREIGN KEY \("issueId"\) REFERENCES issues\(id\) ON DELETE SET NULL NOT VALID;/)
  assert.match(migration, /ALTER TABLE agent_runs VALIDATE CONSTRAINT "agent_runs_issueId_fkey";/)
})
