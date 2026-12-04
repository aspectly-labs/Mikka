import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ios = {
  name: 'Native iOS',
  decision: 'docs/design/decisions/2026-12-04-1748-archive-native-ios.md',
  roots: ['app/api/mobile', 'apps/ios', 'apps/mobile', 'mobile-next'],
  files: new Set([
    '.github/workflows/mobile-next-ios.yml',
    '.github/workflows/mobile-next-update.yml',
    'lib/coordinator/mobile-tool-projection.ts',
    'lib/coordinator/mobile-tool-projection.test.ts',
    'scripts/mobile-ota-credentials.test.mjs',
    'scripts/release/ios-app-store-signing.mjs',
    'scripts/release/ios-app-store-signing.test.mjs',
    'scripts/release/ios-manual-signing.rb',
    'scripts/release/mobile-next-update.mjs',
    'scripts/release/mobile-next-update.test.mjs',
  ]),
}

export function checkArchivedSurfaces(root, eventName, event) {
  const range = eventName === 'pull_request'
    ? [event.pull_request?.base?.sha, event.pull_request?.head?.sha]
    : eventName === 'merge_group' ? [event.merge_group?.base_sha, event.merge_group?.head_sha] : null
  if (!range) return
  if (!range.every(revision => /^[0-9a-f]{40}$/.test(revision ?? ''))) {
    throw new Error('Archived surface check requires the exact GitHub base and head revisions')
  }

  const paths = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${range[0]}...${range[1]}`, '--'], {
    cwd: root, encoding: 'utf8',
  }).split('\0')
  const blocked = paths.filter(file => ios.files.has(file) || ios.roots.some(path => file === path || file.startsWith(`${path}/`)))
  if (blocked.length) {
    throw new Error(`${ios.name} is archived (${ios.decision}). Candidate paths\n${blocked.map(file => `- ${JSON.stringify(file)}`).join('\n')}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  checkArchivedSurfaces(process.env.CI_CANDIDATE_ROOT || process.cwd(), process.env.GITHUB_EVENT_NAME, event)
}
