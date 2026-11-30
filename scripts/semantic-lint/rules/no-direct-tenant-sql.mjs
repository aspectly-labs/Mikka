/**
 * Ratchet for mikka-cloud#633: tenant-table SQL belongs behind scoped readers.
 * The baseline records the current occurrence count per existing file. A file
 * may reduce that count, but any net-new direct tenant SQL is an error.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const RULE_NAME = 'no-direct-tenant-sql'
export const ALLOWLIST = Object.freeze([])

const baselinePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tenant-sql-baseline.json')
const BASELINE = Object.freeze(JSON.parse(fs.readFileSync(baselinePath, 'utf8')))
const TENANT_SQL_RE = /\b(?:from|join|update|into)\s+(?:only\s+)?(?:[\"']?[a-zA-Z_$][\w$]*[\"']?\.)?[\"']?(artifacts|artifact_versions|agent_runs|run_messages|run_captures|run_checkpoints|issues|bots|coordinator_messages|chat_attachments)[\"']?\b/gi
const PRE_FILTER_RE = /(?:artifacts|artifact_versions|agent_runs|run_messages|run_captures|run_checkpoints|issues|bots|coordinator_messages|chat_attachments)/i
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/

export const noDirectTenantSqlRule = Object.freeze({
  name: RULE_NAME,
  description: 'Tenant-table SQL must enter through the TenantScope data-access layer; baseline direct-SQL counts may only decrease.',
  allowlist: ALLOWLIST,
  matchesFile(relPath) {
    return !TEST_FILE_RE.test(relPath) && relPath !== 'scripts/semantic-lint/tenant-sql-baseline.json'
  },
  mightMatch(source) {
    return PRE_FILTER_RE.test(source)
  },
  check(ctx) {
    const matches = [...ctx.source.matchAll(TENANT_SQL_RE)]
    if (!matches.length) return
    const baseline = BASELINE[ctx.relPath] ?? 0
    if (matches.length <= baseline) return
    for (const match of matches.slice(baseline)) {
      ctx.report(match.index ?? 0, `Direct tenant SQL for "${match[1]}" bypasses the TenantScope data-access layer. Move this read/write behind a scoped reader; the baseline count may only decrease.`)
    }
  },
})

export default noDirectTenantSqlRule
