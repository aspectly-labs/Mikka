#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const contracts = {
  project: {
    informational: new Set(['total', 'member_values', 'projects_with_duplicate_members', 'projects_with_duplicate_labels', 'projects_with_duplicate_dependencies', 'projects_with_duplicate_milestone_ids']),
    violations: new Set([
      'invalid_status', 'invalid_priority', 'description_over_output_limit', 'lead_over_output_limit', 'properties_not_object',
      'missing_color', 'missing_members', 'missing_labels', 'missing_dependency_ids', 'missing_milestones',
      'invalid_color', 'invalid_health', 'members_not_array', 'labels_not_array', 'dependency_ids_not_array', 'milestones_not_array',
      'labels_over_20', 'dependency_ids_over_50', 'milestones_over_50',
      'invalid_member_values', 'invalid_label_values',
      'invalid_dependency_ids', 'milestones_not_object', 'invalid_milestone_ids',
      'invalid_milestone_names', 'invalid_milestone_dates', 'invalid_milestone_completed',
    ]),
  },
  artifact: {
    informational: new Set(['total_artifacts', 'total_versions', 'max_versions_per_artifact', 'artifacts_with_version_gaps']),
    violations: new Set([
      'invalid_kind', 'invalid_engine', 'invalid_artifact_type', 'invalid_title_length', 'external_id_over_output_limit',
      'invalid_latest_version', 'invalid_version_numbers', 'invalid_author_name_lengths', 'empty_storage_keys',
      'non_sha256_length_hashes', 'negative_sizes', 'artifacts_over_1000_versions',
    ]),
  },
}

function auditFrom(value, file) {
  if (Array.isArray(value) && value.length === 1 && value[0] && typeof value[0] === 'object' && !Array.isArray(value[0])) return auditFrom(value[0], file)
  if (value && typeof value === 'object' && !Array.isArray(value) && value.audit && typeof value.audit === 'object' && !Array.isArray(value.audit)) return value.audit
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  throw new Error(`${file}: expected one audit object or a one-row SQL/Neon result`)
}

export function auditViolations(type, audit) {
  const contract = contracts[type]
  assert.ok(contract, `unknown output-contract audit type ${type}`)
  const errors = []
  const known = new Set([...contract.informational, ...contract.violations])
  for (const key of Object.keys(audit).sort()) {
    if (!known.has(key)) errors.push(`${key} is not classified as informational or a violation`)
  }
  for (const key of known) {
    if (!(key in audit)) errors.push(`${key} is missing`)
    else if (!Number.isInteger(audit[key]) || audit[key] < 0) errors.push(`${key} must be a nonnegative integer`)
  }
  for (const key of contract.violations) {
    if (audit[key] > 0) errors.push(`${key}=${audit[key]} legacy rows violate the frozen output contract`)
  }
  return errors
}

export function checkAuditFile(type, file) {
  const audit = auditFrom(JSON.parse(readFileSync(file, 'utf8')), file)
  return auditViolations(type, audit)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const type = process.argv[2]
  const file = process.argv[3]
  if (!type || !file) {
    console.error('usage: node scripts/output-contract-audit/check.mjs <project|artifact> <audit-json>')
    process.exit(2)
  }
  const errors = checkAuditFile(type, file)
  if (errors.length) {
    for (const error of errors) console.error(error)
    process.exit(1)
  }
  console.log(`${type} output-contract audit passed`)
}
