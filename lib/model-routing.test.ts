import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveModelCapabilities } from './model-capabilities'

test('native reports supply efforts without a local table of model names', () => {
  const claude = JSON.parse(readFileSync(new URL('../packages/daemon/test/fixtures/claude-code-2.1.309-initialize.json', import.meta.url), 'utf8'))
  for (const row of claude.response.response.models) {
    const { efforts: offered } = resolveModelCapabilities({ advertisedEfforts: row.supportedEffortLevels })
    assert.ok(offered.length)
    for (const effort of offered) assert.ok(row.supportedEffortLevels.includes(effort))
  }
  const codex = JSON.parse(readFileSync(new URL('../packages/daemon/test/fixtures/codex-0.163.0-model-list.json', import.meta.url), 'utf8'))
  for (const row of codex.result.data) {
    const reported = row.supportedReasoningEfforts.map((item: { reasoningEffort: string }) => item.reasoningEffort)
    const { efforts: offered } = resolveModelCapabilities({ advertisedEfforts: reported })
    assert.ok(offered.length)
    for (const effort of offered) assert.ok(reported.includes(effort))
    assert.ok(!(offered as readonly string[]).includes('ultra'))
  }
})
