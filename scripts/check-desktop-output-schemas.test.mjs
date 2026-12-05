import assert from 'node:assert/strict'
import test from 'node:test'
import { outputSchemaViolations } from './check-desktop-output-schemas.mjs'

const baseline = { unfrozenCount: 1, frozenActions: ['good.action'], unfrozenActions: ['legacy.action'] }
const registry = "const functions = {\n  'good.action': good,\n  'legacy.action': legacy,\n}\n"
const outputs = "export const schemas = {\n  'good.action': schema,\n}\n"

test('a legal shrink-only output freeze ledger passes', () => {
  assert.deepEqual(outputSchemaViolations(registry, outputs, baseline), [])
})

test('new unfrozen actions and removed frozen schemas are rejected', () => {
  const added = registry.replace('}\n', "  'new.action': added,\n}\n")
  assert.ok(outputSchemaViolations(added, outputs, baseline).some(v => v.includes('without a producer output schema')))
  assert.ok(outputSchemaViolations(registry, 'export const schemas = {}\n', baseline).some(v => v.includes('regressed')))
})

test('schemas cannot be attached to unregistered actions', () => {
  const wrong = outputs.replace('}\n', "  'ghost.action': schema,\n}\n")
  assert.ok(outputSchemaViolations(registry, wrong, baseline).some(v => v.includes('no registered RPC action')))
})
