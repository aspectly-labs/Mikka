import assert from 'node:assert/strict'
import test from 'node:test'
import type { PoolClient } from 'pg'
import { configureFactoryCheck } from './checks'
import type { FactoryTask } from './store'

test('independent delivery prompt carries host execution observations and usable file evidence, without producer credentials', async () => {
  const sha = 'a'.repeat(40)
  let proofReads = 0
  let acceptanceUpdated = false
  const tx = { query: async (sql: string, args: unknown[]) => {
    if (sql.startsWith('SELECT c.*')) return { rows: [{ id: 'candidate', kind: 'deliverable', executionSha: sha,
      deviceId: 'device', deviceRepoId: 'repo', environment: 'device:device', repository: '/delivery', repoPath: '/delivery',
      remoteUrl: null, enabled: true, deviceKind: 'cloud', runtimeBotId: 'bot', runtimeWorkspaceId: 'workspace', agentId: 'agent', harness: 'claude_code',
      harnesses: [{ harness: 'claude_code', installed: true }],
      producerExecution: { runId: 'producer', sessionId: 'native-session', status: 'succeeded', model: 'deepseek-flash', harness: 'claude_code', observedModel: null },
      producerDefinition: { apiKey: 'private-key-must-not-appear' }, producerReport: { summary: 'Produced the file.' },
    }] }
    if (sql.startsWith('SELECT m."deviceId"')) {
      assert.deepEqual(args, ['agent', 'repo', 'bot', 'owner', 'workspace'])
      return { rows: [{ deviceId: 'device', harness: 'claude_code' }] }
    }
    if (sql.includes(`producer."questionContinuation"->>'questionId' IS NOT NULL`)) proofReads++
    if (sql.startsWith('SELECT c.id,c.kind')) return { rows: [{ id: 'candidate', kind: 'deliverable', reportedSha: sha }] }
    if (sql.includes('i.id AS "inputChunkId",o.id AS "outputChunkId"')) {
      assert.deepEqual(args, ['producer', 'native-session', 'owner', 'issue', 'candidate', 'task', 'owner', 'issue'])
      return { rows: [{ inputChunkId: 'input-id', outputChunkId: 'output-id', seq: 1, toolName: 'bash', inputJson: JSON.stringify({ command: 'git diff --check && git status --short' }), outputType: 'tool-output-available', outputJson: JSON.stringify({ exitCode: 0, output: ' M DELIVERY.txt' }), inputTruncated: false, outputTruncated: false }] }
    }
    if (sql.includes(`SET kind='acceptance'`)) {
      assert.deepEqual(args, [sha, 'check-run', 'owner', 'issue'])
      acceptanceUpdated = true
    }
    return { rows: [], rowCount: 1 }
  } } as unknown as PoolClient
  const configured = await configureFactoryCheck(tx, { stage: 'review', status: 'pending', candidateId: 'candidate', id: 'task', userId: 'owner', issueId: 'issue', attemptId: 'attempt' } as FactoryTask, 'check-run')
  assert.equal(acceptanceUpdated, true)
  const prompt = configured.inputs.map(block => block.text).join('\n')
  assert.equal(proofReads, 1, 'command and execution observations share the same continuation check')
  assert.match(prompt, /Persisted producer command observations/)
  assert.match(prompt, /git diff --check/)
  assert.match(prompt, /input-id/)
  assert.match(prompt, /not the producer report/)
  assert.match(prompt, /may precede the host-retained deliverable commit/)
  assert.match(prompt, /mikka\.inspect_artifact/)
  assert.match(prompt, /mikka\.inspect_repository/)
  assert.match(prompt, /baseCommit/)
  assert.match(prompt, /sourceCommit/)
  assert.match(prompt, /truncated/)
  assert.match(prompt, /Keep each original acceptance criterion distinct/)
  assert.match(prompt, /Validation belongs to implementation; no separate verification stage follows/)
  assert.match(prompt, /status:"unverified", passed:false and a concrete reason/)
  assert.doesNotMatch(prompt, /using real commands and observations/)
  assert.match(prompt, /If a criterion explicitly requires independent command execution, report the missing capability/)
  assert.match(prompt, /contentUtf8/)
  assert.match(prompt, /expectedUtf8/)
  assert.match(prompt, /Do not pass a criterion from the producer report alone/)
  assert.doesNotMatch(prompt, /Use the granted mikka\.verify_command tool/)
  assert.match(prompt, /"runId":"producer".*"sessionId":"native-session".*"model":"deepseek-flash".*"harness":"claude_code"/)
  assert.match(prompt, /not a provider billing log or proof of an alias version/)
  assert.match(prompt, /nativeClaim/)
  assert.match(prompt, /A null observedModel remains unknown/)
  assert.match(prompt, /Missing or conflicting required routing evidence remains unverified/)
  assert.match(prompt, /Missing observations are not observed mismatches/)
  assert.doesNotMatch(prompt, /private-key-must-not-appear/)
})
