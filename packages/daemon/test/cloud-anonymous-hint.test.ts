import { afterEach, describe, expect, it } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { defaultRunPolicy } from '@mikka/protocol/agent-policy'
import { consumeCloudBootstrap } from '../src/cloud-bootstrap'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
describe.each(['claude', 'codex'] as const)('%s bootstrap sidecar', harness => {
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'claude-hint-')); roots.push(root)
  const config = { deviceId: randomUUID(), workspaceId: randomUUID(), credential: 'orv_' + 'a'.repeat(43), server: 'https://mikka.example' }
  const body = JSON.stringify(config), hash = createHash('sha256').update(body).digest('hex'), runId = randomUUID()
  writeFileSync(join(root, 'bootstrap.json'), body, { mode: 0o600 })
  writeFileSync(join(root, 'initial-run.json'), JSON.stringify({ version: 1, runId, bootstrapSha256: hash }), { mode: 0o600 })
  const hint = { version: 1, runId, bootstrapSha256: hash, profile: harness === 'codex' ? 'cloud_repository_codex_0166_v1' : 'cloud_repository_claude_v1', model: harness + '-any-explicit-model',
    effort: 'high', github: true, diagnostics: false, kind: 'implement', policy: defaultRunPolicy(), mailboxTools: [],
    decisionCatalogue: { version: 1, tool: { name: 'record_decision', title: 'Record decision', description: 'Fixture',
      inputSchema: { type: 'object', properties: {} }, annotations: { idempotentHint: true } } } }
  const path = join(root, 'anonymous-' + harness + '.json')
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  return { root, path, hint, write, consume: () => consumeCloudBootstrap(join(root, 'bootstrap.json')) }
}
it.each(['legacy', 'empty', 'missing', 'malformed'])('discards %s pre-claim hints while preserving the bound locator', kind => {
  const f = fixture()
  if (kind === 'legacy') f.write(f.hint)
  else if (kind !== 'missing') writeFileSync(f.path, kind === 'empty' ? '' : '{', { mode: 0o600 })
  const result = f.consume()
  expect(result.initialRunId).toBe(f.hint.runId)
  expect(result).not.toHaveProperty('anonymousClaudeHint')
  expect(result).not.toHaveProperty('anonymousCodexHint')
  expect(existsSync(f.path)).toBe(false)
})
it.each(['public', 'symlink', 'directory', 'fifo'])('rejects unsafe %s metadata instead of weakening filesystem permission checks', kind => {
  const f = fixture()
  if (kind === 'fifo') execFileSync('mkfifo', ['-m', '600', f.path])
  else if (kind === 'directory') mkdirSync(f.path)
  else if (kind === 'symlink') symlinkSync(join(f.root, 'initial-run.json'), f.path)
  else { f.write(f.hint); chmodSync(f.path, 0o644) }
  expect(f.consume).toThrow()
})

})
