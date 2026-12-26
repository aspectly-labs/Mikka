import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { auditActionBindings } from './interaction-policy.mjs'
import { auditEntityDetail, verifyEntityContracts } from './entity-ui-policy.mjs'
import { auditRepository as auditPollingRepository } from './polling-policy.mjs'
import { auditRepository as auditErrorCauseRepository } from './error-cause-policy.mjs'

import { officialRendererFiles } from './official-ui-tree.mjs'

const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0')
const files = tracked.filter(file => existsSync(file) && (
  /^apps\/(?:mobile|desktop)\/.*\.[jt]sx?$/.test(file) ||
  /\.[cm]?[jt]sx?$/.test(file) && !/^(?:apps|packages|scripts|node_modules|\.next|\.vercel|out|build|user_read_only_context|v0_memories|\.claude)\//.test(file) && !file.endsWith('.d.ts')
))
const diagnostics = verifyEntityContracts(file => existsSync(file) ? readFileSync(file, 'utf8') : undefined)
for (const file of files) diagnostics.push(...auditEntityDetail(file, readFileSync(file, 'utf8')))
const clientFiles = [
  ...tracked.filter(file => /^apps\/(?:mobile\/(?:app|components|features|shared|slots)|desktop\/src\/renderer|frontend\/src)\/.*\.[jt]sx$/.test(file) && existsSync(file)),
  ...officialRendererFiles.filter(file => file.endsWith('.tsx')),
]
for (const file of clientFiles) diagnostics.push(...auditActionBindings(file, readFileSync(file, 'utf8')))
// Polling covers web, mobile, daemon and workflows, so it lists its own files; stale allowlist
// entries fail in scripts/polling-policy.test.mjs (docs/design/decisions/2026-11-05-0200-no-new-polling.md).
diagnostics.push(...auditPollingRepository())
// Error causes and copy for user-reachable codes cover web, daemon and workflows too; stale allowlist
// entries fail in scripts/error-cause-policy.test.mjs (docs/design/decisions/2026-11-05-0330-error-causes.md).
diagnostics.push(...auditErrorCauseRepository())
const counts = Object.fromEntries([...new Set(diagnostics.map(d => d.rule))].sort().map(rule => [rule, diagnostics.filter(d => d.rule === rule).length]))
if (process.argv.includes('--json')) console.log(JSON.stringify({ files: files.length, clientInteractionFiles: clientFiles.length, errors: diagnostics.length, counts, diagnostics }, null, 2))
else {
  for (const diagnostic of diagnostics) console.error(`${diagnostic.file}:${diagnostic.line}:${diagnostic.column} error [${diagnostic.rule}] ${diagnostic.message}`)
  console.log(`UI policy: ${files.length} entity files, ${clientFiles.length} client files checked for action bindings, ${diagnostics.length} total errors.`)
  console.log(JSON.stringify(counts, null, 2))
}
process.exitCode = diagnostics.length ? 1 : 0
