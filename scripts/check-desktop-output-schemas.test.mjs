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

test('a frozen schema must be moved out of the legacy unfrozen ledger', () => {
  const output = outputs.replace('}\n', "  'legacy.action': schema,\n}\n")
  const violations = outputSchemaViolations(registry, output, baseline)
  assert.ok(violations.some(v => v.includes('missing from the freeze ledger')))
  assert.ok(violations.some(v => v.includes('both frozen and legacy-unfrozen')))
})

test('output schemas cannot normalize producer values during validation', () => {
  for (const method of ['transform', 'default', 'trim', 'toLowerCase', 'toUpperCase']) {
    const output = outputs.replace('schema,', `z.string().${method}(),`)
    assert.ok(outputSchemaViolations(registry, output, baseline).some(v => v.includes(`.${method}()`)), method)
  }
})
