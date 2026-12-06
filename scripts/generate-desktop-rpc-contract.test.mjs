import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { BASELINE_PATH } from './check-desktop-output-schemas.mjs'
import {
  CONTRACT_ARTIFACT_PATH,
  JSON_SCHEMA_DIALECT,
  buildDesktopRpcContract,
  formatContractArtifact,
  serializeOutputSchema,
  verifyDesktopRpcContractArtifact,
} from './generate-desktop-rpc-contract.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const baseline = JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8'))

test('checked-in generated desktop RPC JSON Schema artifact matches live frozen schemas with zero drift', () => {
  const generated = buildDesktopRpcContract({ baseline })
  const checkedIn = readFileSync(join(root, CONTRACT_ARTIFACT_PATH), 'utf8')
  assert.deepEqual(verifyDesktopRpcContractArtifact(checkedIn, generated), [])
  assert.equal(generated.jsonSchemaDialect, JSON_SCHEMA_DIALECT)
  assert.equal(generated.frozenActionCount, baseline.frozenActions.length)
  assert.match(generated.schemaDigest, /^[0-9a-f]{64}$/)
  for (const action of baseline.frozenActions) {
    const entry = generated.actions[action]
    assert.ok(entry, `${action} must be present in generated contract`)
    assert.match(entry.schemaDigest, /^[0-9a-f]{64}$/)
    assert.equal(entry.outputSchema.$schema, JSON_SCHEMA_DIALECT)
  }
})

test('contract generation is deterministic across repeated runs', () => {
  const first = buildDesktopRpcContract({ baseline })
  const second = buildDesktopRpcContract({ baseline })
  assert.equal(first.schemaDigest, second.schemaDigest)
  assert.equal(formatContractArtifact(first), formatContractArtifact(second))
})

test('wire-tagged Date and undefined types export to exact $mikka wire-tag JSON Schemas', () => {
  const dateSchema = serializeOutputSchema(z.strictObject({ createdAt: z.date() }), 'fixture.date')
  assert.deepEqual(dateSchema.properties.createdAt, {
    additionalProperties: false,
    properties: {
      $mikka: { const: 'date' },
      value: { format: 'date-time', type: 'string' },
    },
    required: ['$mikka', 'value'],
    type: 'object',
  })

  const undefinedSchema = serializeOutputSchema(z.strictObject({ params: z.undefined().optional() }), 'fixture.undef')
  assert.deepEqual(undefinedSchema.properties.params, {
    additionalProperties: false,
    properties: {
      $mikka: { const: 'undefined' },
    },
    required: ['$mikka'],
    type: 'object',
  })

  const generated = buildDesktopRpcContract({ baseline })
  const projectSchema = generated.actions['projects.listWorkspaceProjects'].outputSchema
  assert.deepEqual(projectSchema.items.properties.createdAt.properties.$mikka, { const: 'date' })
})

test('contract generator and verifier fail closed on drift, baseline mismatch, and unsupported Zod types', () => {
  const generated = buildDesktopRpcContract({ baseline })
  const tampered = formatContractArtifact({ ...generated, schemaDigest: '0'.repeat(64) })
  assert.ok(verifyDesktopRpcContractArtifact(tampered, generated).some(v => v.includes('schemaDigest mismatch')))
  assert.ok(verifyDesktopRpcContractArtifact('{not-json', generated).some(v => v.includes('not valid JSON')))

  assert.throws(
    () => buildDesktopRpcContract({ baseline: { frozenActions: ['desktop.session'] } }),
    /do not match/,
  )
  assert.throws(
    () => serializeOutputSchema(z.strictObject({ id: z.bigint() }), 'fixture.bigint'),
    /unsupported Zod type "bigint"/,
  )
  assert.throws(
    () => serializeOutputSchema(z.strictObject({ map: z.map(z.string(), z.string()) }), 'fixture.map'),
    /unsupported Zod type "map"/,
  )
})
