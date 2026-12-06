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
  sha256Json,
  sourceFileDigests,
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

test('producer .refine() and .superRefine() checks are recorded as x-mikka-producer-refinements and affect schemaDigest', () => {
  const schemaA = z.strictObject({ value: z.number().refine(v => v <= 10) })
  const schemaB = z.strictObject({ value: z.number().refine(v => v <= 20) })
  const jsonA = serializeOutputSchema(schemaA, 'fixture.refineA')
  const jsonB = serializeOutputSchema(schemaB, 'fixture.refineB')

  assert.equal(jsonA.properties.value['x-mikka-producer-refinements'].length, 1)
  assert.match(jsonA.properties.value['x-mikka-producer-refinements'][0].digest, /^[0-9a-f]{64}$/)
  assert.notEqual(sha256Json(jsonA), sha256Json(jsonB))

  const generated = buildDesktopRpcContract({ baseline })
  assert.ok(
    generated.actions['agents.getIssueThreadContext'].outputSchema['x-mikka-producer-refinements']?.length >= 1,
    'refined frozen schemas record x-mikka-producer-refinements',
  )

  const digests = sourceFileDigests(root, generated.source)
  for (const requiredPath of [
    'lib/desktop-rpc/output-schemas.ts',
    'lib/desktop-rpc/wire.ts',
    'scripts/desktop-output-schema-baseline.json',
    'lib/cloud-computer/machine-pricing.ts',
    'lib/context-usage.ts',
  ]) {
    assert.match(digests[requiredPath], /^[0-9a-f]{64}$/, `${requiredPath} must be hashed in provenance`)
  }
})
