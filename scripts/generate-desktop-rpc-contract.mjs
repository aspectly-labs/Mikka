import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { desktopActionOutputSchemas } from '../lib/desktop-rpc/output-schemas.ts'
import { DESKTOP_RPC_VERSION } from '../lib/desktop-rpc/version.ts'
import { BASELINE_PATH } from './check-desktop-output-schemas.mjs'

export const CONTRACT_ARTIFACT_PATH = 'docs/architecture/desktop-rpc-contract.generated.json'
export const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema'

const UNSUPPORTED_ZOD_TYPES = new Set([
  'bigint',
  'custom',
  'function',
  'map',
  'nan',
  'promise',
  'set',
  'symbol',
  'transform',
  'void',
])

const compareCodePoints = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort(compareCodePoints)
        .map(key => [key, canonicalize(value[key])]),
    )
  }
  return value
}

export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function sha256Json(value) {
  return sha256Text(JSON.stringify(canonicalize(value)))
}

export function serializeOutputSchema(schema, actionName = '<unknown>') {
  const jsonSchema = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    unrepresentable: 'any',
    override(ctx) {
      const defType = ctx.zodSchema?._zod?.def?.type
      if (defType === 'date') {
        ctx.jsonSchema.type = 'object'
        ctx.jsonSchema.properties = {
          $mikka: { const: 'date' },
          value: { type: 'string', format: 'date-time' },
        }
        ctx.jsonSchema.required = ['$mikka', 'value']
        ctx.jsonSchema.additionalProperties = false
      } else if (defType === 'undefined') {
        ctx.jsonSchema.type = 'object'
        ctx.jsonSchema.properties = {
          $mikka: { const: 'undefined' },
        }
        ctx.jsonSchema.required = ['$mikka']
        ctx.jsonSchema.additionalProperties = false
      } else if (UNSUPPORTED_ZOD_TYPES.has(defType)) {
        throw new Error(`${actionName}: unsupported Zod type "${defType}" in JSON Schema export`)
      }

      const customChecks = (ctx.zodSchema?._zod?.def?.checks ?? []).filter(
        check => check?._zod?.def?.check === 'custom',
      )
      if (customChecks.length > 0) {
        ctx.jsonSchema['x-mikka-producer-refinements'] = customChecks.map(check => ({
          digest: sha256Text(String(check._zod.def.fn ?? '')),
        }))
      }
    },
  })
  return canonicalize(jsonSchema)
}

export function buildDesktopRpcContract({
  schemas = desktopActionOutputSchemas,
  baseline,
  wireProtocolVersion = DESKTOP_RPC_VERSION,
} = {}) {
  const schemaNames = Object.keys(schemas).sort(compareCodePoints)
  if (baseline) {
    const expected = [...(baseline.frozenActions ?? [])].sort(compareCodePoints)
    if (schemaNames.length !== expected.length || schemaNames.some((name, index) => name !== expected[index])) {
      throw new Error('Frozen output schemas do not match scripts/desktop-output-schema-baseline.json')
    }
  }

  const actions = {}
  for (const name of schemaNames) {
    const schema = schemas[name]
    if (!schema) continue
    const outputSchema = serializeOutputSchema(schema, name)
    actions[name] = {
      schemaDigest: sha256Json(outputSchema),
      outputSchema,
    }
  }

  return {
    contractVersion: 1,
    wireProtocolVersion,
    jsonSchemaDialect: JSON_SCHEMA_DIALECT,
    generator: 'scripts/generate-desktop-rpc-contract.mjs',
    source: {
      baseline: BASELINE_PATH,
      outputSchemas: 'lib/desktop-rpc/output-schemas.ts',
      wireCodec: 'lib/desktop-rpc/wire.ts',
    },
    frozenActionCount: schemaNames.length,
    schemaDigest: sha256Json(actions),
    actions,
  }
}

export function formatContractArtifact(contract) {
  return `${JSON.stringify(contract, null, 2)}\n`
}

export function verifyDesktopRpcContractArtifact(actualText, expectedContract) {
  const violations = []
  let parsed
  try {
    parsed = JSON.parse(actualText)
  } catch (error) {
    return [`${CONTRACT_ARTIFACT_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`]
  }

  if (parsed.schemaDigest !== expectedContract.schemaDigest) {
    violations.push(`schemaDigest mismatch: checked-in ${parsed.schemaDigest ?? '<missing>'} !== generated ${expectedContract.schemaDigest}`)
  }
  if (parsed.frozenActionCount !== expectedContract.frozenActionCount) {
    violations.push(`frozenActionCount mismatch: checked-in ${parsed.frozenActionCount} !== generated ${expectedContract.frozenActionCount}`)
  }
  const expectedText = formatContractArtifact(expectedContract)
  if (actualText !== expectedText) {
    violations.push(`${CONTRACT_ARTIFACT_PATH} is out of date; run pnpm generate:desktop-rpc-contract`)
  }
  return violations
}

function readBaseline(root) {
  return JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8'))
}

function resolveLocalImport(root, fromFile, specifier) {
  let candidateBase
  if (specifier.startsWith('@/')) {
    candidateBase = join(root, specifier.slice(2))
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    candidateBase = join(dirname(join(root, fromFile)), specifier)
  } else {
    return null
  }
  const candidates = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.mts`,
    `${candidateBase}.mjs`,
    `${candidateBase}.js`,
    join(candidateBase, 'index.ts'),
    join(candidateBase, 'index.mjs'),
  ]
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        const rel = relative(root, candidate).replaceAll('\\', '/')
        if (!rel.startsWith('..')) return rel
      }
    } catch {
      // candidate does not exist
    }
  }
  return null
}

export function collectTransitiveSourcePaths(root, entryPaths) {
  const visited = new Set()
  const queue = [...entryPaths]
  const importPattern = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g

  while (queue.length > 0) {
    const relPath = queue.shift()
    if (!relPath || visited.has(relPath)) continue
    visited.add(relPath)
    if (!/\.(?:ts|mts|mjs|js)$/.test(relPath)) continue
    const content = readFileSync(join(root, relPath), 'utf8')
    for (const match of content.matchAll(importPattern)) {
      const resolved = resolveLocalImport(root, relPath, match[1])
      if (resolved && !visited.has(resolved)) queue.push(resolved)
    }
  }
  return [...visited].sort(compareCodePoints)
}

export function sourceFileDigests(root, sourcePaths) {
  const paths = collectTransitiveSourcePaths(root, Object.values(sourcePaths))
  return Object.fromEntries(
    paths.map(relativePath => [
      relativePath,
      sha256Text(readFileSync(join(root, relativePath))),
    ]),
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const args = new Set(process.argv.slice(2))
  const baseline = readBaseline(root)
  const contract = buildDesktopRpcContract({ baseline })
  const artifactPath = join(root, CONTRACT_ARTIFACT_PATH)

  if (args.has('--print-provenance')) {
    console.log(JSON.stringify({
      artifactPath: CONTRACT_ARTIFACT_PATH,
      wireProtocolVersion: contract.wireProtocolVersion,
      frozenActionCount: contract.frozenActionCount,
      schemaDigest: contract.schemaDigest,
      sourceFiles: sourceFileDigests(root, contract.source),
    }, null, 2))
    process.exit(0)
  }

  if (args.has('--check')) {
    let actualText
    try {
      actualText = readFileSync(artifactPath, 'utf8')
    } catch {
      console.error(`- missing ${CONTRACT_ARTIFACT_PATH}; run pnpm generate:desktop-rpc-contract`)
      process.exit(1)
    }
    const violations = verifyDesktopRpcContractArtifact(actualText, contract)
    if (violations.length) {
      console.error(violations.map(violation => `- ${violation}`).join('\n'))
      process.exit(1)
    }
    console.log(`desktop RPC JSON Schema contract OK (${contract.frozenActionCount} actions, digest ${contract.schemaDigest.slice(0, 12)})`)
    process.exit(0)
  }

  writeFileSync(artifactPath, formatContractArtifact(contract), 'utf8')
  console.log(`wrote ${CONTRACT_ARTIFACT_PATH} (${contract.frozenActionCount} actions, digest ${contract.schemaDigest.slice(0, 12)})`)
}
