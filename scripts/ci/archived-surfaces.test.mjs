import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import yaml from 'js-yaml'
import { checkArchivedSurfaces } from './archived-surfaces.mjs'

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'mikka-archive-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (file, body) => {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
  }
  const commit = () => {
    git('add', '-A')
    git('commit', '-m', 'Archive policy fixture')
    return git('rev-parse', 'HEAD')
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'Archive policy test')
  git('config', 'user.email', 'archive-test@example.invalid')
  write('apps/mobile/client.ts', 'native client\n')
  write('docs/README.md', 'fixture docs\n')
  return { root, git, write, commit, base: commit() }
}

function pullRequest(base, head) {
  return { pull_request: { base: { sha: base }, head: { sha: head } } }
}

test('Web, Electron and shared changes pass from a branch behind the release freeze', t => {
  const { root, git, write, commit, base } = repository(t)
  git('switch', '-c', 'web-change')
  write('apps/frontend/src/headless.ts', 'web renderer\n')
  write('apps/desktop/src/window.ts', 'desktop window\n')
  write('app/api/mobile/open/route.ts', 'desktop handoff\n')
  write('app/api/mobile/threads/[id]/route.ts', 'shared thread read\n')
  write('lib/coordinator/mobile-tool-projection.ts', 'shared endpoint presentation\n')
  write('lib/mobile-web-scope.ts', 'shared handoff\n')
  write('scripts/mobile-ota-credentials.test.mjs', 'desktop identity tests\n')
  const head = commit()

  git('switch', 'main')
  write('.github/workflows/mobile-next-ios.yml', 'archived workflow\n')
  const currentMain = commit()
  assert.doesNotThrow(() => checkArchivedSurfaces(root, 'pull_request', pullRequest(currentMain, head)))
  assert.doesNotThrow(() => checkArchivedSurfaces(root, 'push', {}))
})

test('the gate rejects native changes, including the old path of a rename to documentation', t => {
  const { root, write, commit, base } = repository(t)
  renameSync(join(root, 'apps/mobile/client.ts'), join(root, 'docs/archived-client.md'))
  write('apps/ios/client.ts', 'new native client\n')
  write('.github/workflows/mobile-next-update.yml', 'native dispatch modification\n')
  const head = commit()
  for (const [eventName, event] of [
    ['pull_request', pullRequest(base, head)],
    ['merge_group', { merge_group: { base_sha: base, head_sha: head } }],
  ]) {
    assert.throws(() => checkArchivedSurfaces(root, eventName, event), error => {
      assert.match(error.message, /Native iOS is archived/)
      assert.match(error.message, /apps\/mobile\/client\.ts/)
      assert.match(error.message, /apps\/ios\/client\.ts/)
      assert.match(error.message, /\.github\/workflows\/mobile-next-update\.yml/)
      assert.doesNotMatch(error.message, /docs\/archived-client\.md/)
      return true
    })
  }
  assert.throws(() => checkArchivedSurfaces(root, 'pull_request', pullRequest('main', head)), /exact GitHub base and head/)
})

test('current main owns the archive gate and every native release job skips before execution', () => {
  const bootstrap = readFileSync(new URL('bootstrap.sh', import.meta.url), 'utf8')
  assert.match(bootstrap, /git show origin\/main:scripts\/ci\/archived-surfaces\.mjs/)
  assert.ok(bootstrap.indexOf('node "$trusted/archived-surfaces.mjs"') < bootstrap.indexOf('pnpm --dir'))
  for (const name of ['mobile-next-ios.yml', 'mobile-next-update.yml']) {
    const source = readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8')
    const jobs = Object.values(yaml.load(source).jobs)
    assert.ok(jobs.length > 0, name)
    for (const job of jobs) assert.match(job.if, /^false && /, name)
  }
})
