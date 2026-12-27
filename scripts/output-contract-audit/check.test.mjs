import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { auditViolations, checkAuditFile } from './check.mjs'

const projectSql = readFileSync(new URL('./project.sql', import.meta.url), 'utf8')
const artifactSql = readFileSync(new URL('./artifact.sql', import.meta.url), 'utf8')

test('project audit accepts a compatible aggregate-only result', () => {
  const audit = Object.fromEntries([
    'invalid_status', 'invalid_priority', 'description_over_output_limit', 'lead_over_output_limit', 'properties_not_object',
    'missing_color', 'missing_members', 'missing_labels', 'missing_dependency_ids', 'missing_milestones', 'invalid_color',
    'invalid_health', 'members_not_array', 'labels_not_array', 'dependency_ids_not_array', 'milestones_not_array',
    'labels_over_20', 'dependency_ids_over_50', 'milestones_over_50', 'invalid_member_values', 'invalid_label_values', 'invalid_dependency_ids', 'milestones_not_object', 'invalid_milestone_ids', 'invalid_milestone_names',
    'invalid_milestone_dates', 'invalid_milestone_completed',
  ].map(key => [key, 0]))
  audit.total = 6; audit.member_values = 2; audit.projects_with_duplicate_members = 0; audit.projects_with_duplicate_labels = 0; audit.projects_with_duplicate_dependencies = 0; audit.projects_with_duplicate_milestone_ids = 0
  assert.deepEqual(auditViolations('project', audit), [])
})

test('artifact audit accepts a compatible aggregate-only result', () => {
  const audit = Object.fromEntries([
    'invalid_kind', 'invalid_engine', 'invalid_artifact_type', 'invalid_title_length', 'external_id_over_output_limit',
    'invalid_latest_version', 'invalid_version_numbers', 'invalid_author_name_lengths', 'empty_storage_keys',
    'non_sha256_length_hashes', 'negative_sizes', 'artifacts_over_1000_versions',
  ].map(key => [key, 0]))
  audit.total_artifacts = 11; audit.total_versions = 21; audit.max_versions_per_artifact = 3; audit.artifacts_with_version_gaps = 0
  assert.deepEqual(auditViolations('artifact', audit), [])
})

test('a nonzero compatibility count is a violation', () => {
  const compatible = Object.fromEntries([
    'invalid_kind', 'invalid_engine', 'invalid_artifact_type', 'invalid_title_length', 'external_id_over_output_limit',
    'invalid_latest_version', 'invalid_version_numbers', 'invalid_author_name_lengths', 'empty_storage_keys',
    'non_sha256_length_hashes', 'negative_sizes', 'artifacts_over_1000_versions',
  ].map(key => [key, 0]))
  Object.assign(compatible, { total_artifacts: 1, total_versions: 1, max_versions_per_artifact: 1, artifacts_with_version_gaps: 0 })
  compatible.invalid_engine = 1
  assert.ok(auditViolations('artifact', compatible).some(error => error.includes('invalid_engine=1')))
})

test('audit JSON may be a one-row Neon response and unclassified keys fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'output-audit-'))
  const file = join(dir, 'artifact.json')
  writeFileSync(file, JSON.stringify([{ audit: { total_artifacts: 0, total_versions: 0, max_versions_per_artifact: 0, artifacts_with_version_gaps: 0, surprise: 0 } }]))
  assert.ok(checkAuditFile('artifact', file).some(error => error.includes('surprise is not classified')))
})

test('SQL queries expose every checker-classified compatibility metric', () => {
  for (const key of ['invalid_status', 'invalid_priority', 'invalid_color', 'invalid_health', 'invalid_dependency_ids', 'invalid_milestone_ids']) assert.ok(projectSql.includes(key), key)
  for (const key of ['invalid_kind', 'invalid_engine', 'invalid_artifact_type', 'invalid_version_numbers', 'invalid_author_name_lengths', 'artifacts_over_1000_versions']) assert.ok(artifactSql.includes(key), key)
})
