import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const BASELINE_PATH = 'scripts/desktop-output-schema-baseline.json'

/** Read the literal schema keys without evaluating any server action or module. */
export function actionNames(source) {
  const file = ts.createSourceFile('schemas.ts', source, ts.ScriptTarget.Latest, true)
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'desktopActionSchemas') continue
      const { initializer } = declaration
      const value = initializer && ts.isSatisfiesExpression(initializer) ? initializer.expression : initializer
      if (!value || !ts.isObjectLiteralExpression(value)) throw new Error('FRONTEND_RPC_REGISTRY_LITERAL_REQUIRED')
      return value.properties.map(property => {
        if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) throw new Error('FRONTEND_RPC_REGISTRY_LITERAL_REQUIRED')
        return property.name.text
      }).sort()
    }
  }
  throw new Error('FRONTEND_RPC_REGISTRY_LITERAL_REQUIRED')
}

export function outputSchemaNames(outputSource) {
  return [...new Set([...outputSource.matchAll(/^  '([^']+)':/gm)].map(match => match[1]))].sort()
}

export function outputSchemaViolations(registrySource, outputSource, baseline) {
  const actions = actionNames(registrySource)
  const frozen = outputSchemaNames(outputSource)
  const violations = []
  for (const method of ['transform', 'default', 'trim', 'toLowerCase', 'toUpperCase']) {
    if (outputSource.includes(`.${method}(`)) violations.push(`output schemas must not use .${method}(); validation proves the wire value and never normalizes it`)
  }
  const actionSet = new Set(actions), frozenSet = new Set(frozen), required = new Set(baseline.frozenActions ?? [])
  const legacyUnfrozen = new Set(baseline.unfrozenActions ?? [])
  for (const name of frozen) if (!actionSet.has(name)) violations.push(`${name} has an output schema but no registered RPC action`)
  for (const name of frozen) {
    if (!required.has(name)) violations.push(`${name} output schema is missing from the freeze ledger`)
    if (legacyUnfrozen.has(name)) violations.push(`${name} is both frozen and legacy-unfrozen in the output ledger`)
  }
  for (const name of required) if (!frozenSet.has(name)) violations.push(`${name} output schema regressed from the freeze ledger`)
  for (const name of actions) if (!frozenSet.has(name) && !legacyUnfrozen.has(name)) violations.push(`${name} is a new desktop RPC action without a producer output schema`)
  const unfrozen = actions.filter(name => !frozenSet.has(name)).length
  if (unfrozen > baseline.unfrozenCount) violations.push(`unfrozen desktop RPC outputs grew from ${baseline.unfrozenCount} to ${unfrozen}`)
  return violations
}

export function readSources(root = fileURLToPath(new URL('..', import.meta.url))) {
  const read = path => readFileSync(join(root, path), 'utf8')
  return { registry: read('lib/desktop-rpc/schemas.ts'), outputs: read('lib/desktop-rpc/output-schemas.ts'), baseline: JSON.parse(read(BASELINE_PATH)) }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { registry, outputs, baseline } = readSources()
  const violations = outputSchemaViolations(registry, outputs, baseline)
  if (violations.length) {
    console.error(violations.map(violation => `- ${violation}`).join('\n'))
    process.exit(1)
  }
  console.log('desktop RPC output schema freeze OK')
}

export function assertValidBaselineShape(baseline) {
  assert.equal(typeof baseline.unfrozenCount, 'number')
  assert.ok(Array.isArray(baseline.frozenActions))
}
