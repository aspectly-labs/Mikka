import assert from 'node:assert/strict'

export type QueueQuery = string | { text: string; rowMode?: string }

export function queueSql(query: QueueQuery) {
  return typeof query === 'string' ? query : query.text
}

export const cloudKeyRead = `SELECT id,"ownerId","workspaceId",provider,name,"baseUrl",protocol,last4,models,
  "modelsError","responsesApi",features,"modelSettings","customHeaders",daybreak FROM model_api_keys
    WHERE ("ownerId"=$1 OR "workspaceId"=$2::uuid)
    ORDER BY ("ownerId" IS NULL),"createdAt",id`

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

/** Resolve parameters by column so defaulted schema fields cannot shift
 * the assertions onto a different part of the frozen run. */
function insertRow(match: RegExpExecArray | null, args: unknown[]) {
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
  return row
}

export function cloudWorkThread(expected: { botId: string; workspaceId: string; ownerId: string; issueId: string; environmentId: string }) {
  let threadId: string | undefined
  return {
    get id() { return threadId },
    query(query: QueueQuery, args: unknown[]) {
      if (typeof query === 'string') return
      const { botId, workspaceId, ownerId, issueId, environmentId } = expected
      if (/^select "id", "workspaceId", "environmentId" from "bots" where "bots"\."id" = \$1 limit \$2$/.test(query.text)) {
        assert.equal(query.rowMode, 'array'); assert.deepEqual(args, [botId, 1])
        return { rows: [[botId, workspaceId, environmentId]], rowCount: 1 }
      }
      if (/^select "id", "workspaceId" from "issues" where \("issues"\."id" = \$1 and "issues"\."workspaceId" = \$2\) limit \$3$/.test(query.text)) {
        assert.equal(query.rowMode, 'array'); assert.deepEqual(args, [issueId, workspaceId, 1])
        return { rows: [[issueId, workspaceId]], rowCount: 1 }
      }
      const insert = /^insert into "threads" \(([^)]+)\) values \(([^)]+)\) returning (.+)$/.exec(query.text)
      const row = insertRow(insert, args)
      if (!row || !insert) return
      assert.equal(query.rowMode, 'array'); assert.equal(threadId, undefined)
      assert.equal(typeof row.id, 'string')
      assert.deepEqual([row.workspace_id, row.owner_id, row.kind, row.bot_id, row.environment_id, row.issue_id],
        [workspaceId, ownerId, 'work', botId, environmentId, issueId])
      threadId = row.id as string
      return { rows: [insert[3]!.split(', ').map(column => row[column.replaceAll('"', '')] ?? null)], rowCount: 1 }
    },
  }
}

export function cloudRunInsert(sql: string, args: unknown[], threadId: string | undefined) {
  const row = insertRow(/^insert into "agent_runs" \(([^)]+)\) values \(([^)]+)\)$/.exec(sql), args)
  if (!row) return
  assert.ok(threadId, 'the admitted Work Thread exists before its Run is inserted')
  assert.equal(row.thread_id, threadId)
  assert.equal(row.status, 'queued')
  assert.equal(row.kind, 'implement')
  assert.equal(row.origin, 'web')
  assert.equal(row.originRef, null)
  return row
}
