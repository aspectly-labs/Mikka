import assert from 'node:assert/strict'

export type QueueQuery = string | { text: string; rowMode?: string }

export function queueSql(query: QueueQuery) {
  return typeof query === 'string' ? query : query.text
}

/** A new cloud task has no source run. These fixtures exercise the real
 * Drizzle row mapper, which requests positional rows from node-postgres. */
export function cloudCheckout(query: QueueQuery, args: unknown[], expected: {
  owner: string; workspaceId: string; issueId: string; agentId: string; repoId: string
  repository: { repoPath: string; baseBranch: string; remoteUrl: string | null }; harness: string
}) {
  assert.ok(typeof query !== 'string' && query.rowMode === 'array')
  const { owner, workspaceId, issueId, agentId, repoId, repository, harness } = expected
  assert.match(query.text, /^select "device_repos"\."repoPath", "device_repos"\."baseBranch", "agent_runs"\."baseBranch", "agent_runs"\."agentDefinition"->'projectExecution', "device_repos"\."remoteUrl", "agents"\."harness" from "device_repos" /)
  assert.match(query.text, /inner join "agents" on \("agents"\."id" = \$1 and "agents"\."userId" = \$2\)/)
  assert.match(query.text, /inner join "issues" on \("issues"\."id" = \$3 and "issues"\."workspaceId" = \$4 and "issues"\."ownershipState" = \$5\)/)
  assert.match(query.text, /left join "agent_runs" on false where \("device_repos"\."id" = \$6 and "device_repos"\."userId" = \$7\)$/)
  assert.deepEqual(args, [agentId, owner, issueId, workspaceId, 'bound', repoId, owner])
  return { rows: [[repository.repoPath, repository.baseBranch, null, null, repository.remoteUrl, harness]], rowCount: 1 }
}

export function legacyThreadBot(query: QueueQuery, args: unknown[], botId: string, workspaceId: string) {
  if (typeof query === 'string' || !/from "bots" left join "coordinator_bots"/.test(query.text)) return
  assert.equal(query.rowMode, 'array')
  assert.match(query.text, /where "bots"\."id" = \$1 limit \$2$/)
  assert.deepEqual(args, [botId, 1])
  return { rows: [[botId, workspaceId, null, null]], rowCount: 1 }
}

/** Resolve parameters by column so defaulted schema fields cannot shift
 * the assertions onto a different part of the frozen run. */
export function cloudRunInsert(sql: string, args: unknown[]) {
  const match = /^insert into "agent_runs" \(([^)]+)\) values \(([^)]+)\)$/.exec(sql)
  if (!match) return
  const columns = match[1]!.split(', ').map(column => column.replaceAll('"', ''))
  const values = match[2]!.split(', ')
  assert.equal(columns.length, values.length)
  const row: Record<string, unknown> = {}
  values.forEach((value, index) => {
    if (value === 'default') return
    assert.match(value, /^\$\d+$/)
    row[columns[index]!] = args[Number(value.slice(1)) - 1]
  })
  assert.equal(row.thread_id, null)
  assert.equal(row.status, 'queued')
  assert.equal(row.kind, 'implement')
  assert.equal(row.origin, 'web')
  assert.equal(row.originRef, null)
  return row
}
