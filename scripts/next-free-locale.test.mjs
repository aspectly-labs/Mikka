import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

/**
 * The locale cookie is `mikka-locale`. Its pre-rename name stays in exactly one
 * owning module contract, `LEGACY_LOCALE_COOKIE` in packages/protocol/src/locale-cookie.mjs
 * (with its `.d.mts` declaration), which retires in
 * release phases: expand (read both, write both), stop writing, stop reading
 * (docs/design/decisions/2026-11-18-1500-retire-next-dependency.md). This test
 * keeps the name in that one module: a reader or writer of the old name
 * elsewhere would otherwise pass CI silently and outlive the migration, and
 * each phase would have to find every use again.
 *
 * Tests may name the old cookie, because they exercise the migration. This
 * file names it too, so it excludes itself.
 */
const root = resolve(import.meta.dirname, '..')
const SELF = 'scripts/next-free-locale.test.mjs'
const CONSTANT_FILE = 'packages/protocol/src/locale-cookie.mjs'
const OWNER_FILES = [CONSTANT_FILE, 'packages/protocol/src/locale-cookie.d.mts']
const LEGACY = 'NEXT_LOCALE'

/** Docs may tell the history; tests drive the migration. */
const NOT_SOURCE = [':!*.md', ':!**/*.md', ':!**/*.test.*', ':!**/test/**', ':!tests/**', ':!.claude/**']

function grep(pattern, extra = [], { wholeWord = false, cwd = root } = {}) {
  try {
    const out = execFileSync('git', ['grep', '-nE', ...(wholeWord ? ['-w'] : []), pattern, '--', '.', ...NOT_SOURCE, `:!${SELF}`, ...extra], { cwd, encoding: 'utf8' })
    return out.split('\n').filter(Boolean)
  } catch (error) {
    // git grep exits 1 with no matches, which is the passing case.
    if (error.status === 1) return []
    throw error
  }
}

test(`no source file outside ${CONSTANT_FILE} names the legacy locale cookie`, () => {
  assert.deepEqual(grep(LEGACY, OWNER_FILES.map(file => `:!${file}`)), [],
    'read with storedLocale and write with localeCookies from @mikka/protocol/locale-cookie instead')
})

test('the legacy name is one named constant whose comment names the retirement phases', async () => {
  const source = await readFile(join(root, CONSTANT_FILE), 'utf8')
  assert.equal(source.split(LEGACY).length - 1, 1, `${CONSTANT_FILE} names the legacy cookie exactly once`)
  assert.match(source, new RegExp(`^export const LEGACY_LOCALE_COOKIE = '${LEGACY}'$`, 'm'))
  assert.match(source, /^export const LOCALE_COOKIE = 'mikka-locale'$/m)
  // No calendar date: self-hosted servers upgrade late and keep writing the old
  // name, so retirement follows releases, and the comment must say which.
  assert.match(source, /Phase 1 \(expand[^]*every writer writes both names/)
  assert.match(source, /Phase 2 \(stop writing\)[^]*rollback window/)
  assert.match(source, /Phase 3 \(stop reading\)[^]*oldest supported self-hosted release[^]*one cookie lifetime/)
})

// git's word mode works on BSD and GNU regex implementations. Keep the
// broader legacy-name search above untouched: only the identifier is a word.
function legacyConstantUsers(cwd = root) {
  const users = grep('LEGACY_LOCALE_COOKIE', [], { wholeWord: true, cwd })
    .map(hit => hit.slice(0, hit.indexOf(':')))
  return [...new Set(users)].sort()
}

test('only the locale-cookie module uses the legacy constant; readers and writers call its helpers', () => {
  assert.deepEqual(legacyConstantUsers(), [...OWNER_FILES].sort())
})

test('a new reader is detected, but similarly named identifiers are not', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'mikka-locale-grep-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd })
  await writeFile(join(cwd, 'reader.ts'), 'read(LEGACY_LOCALE_COOKIE)\n')
  await writeFile(join(cwd, 'other.ts'), 'read(MY_LEGACY_LOCALE_COOKIE, LEGACY_LOCALE_COOKIE_SUFFIX, LEGACY_LOCALE_COOKIE2)\n')
  execFileSync('git', ['add', 'reader.ts', 'other.ts'], { cwd })
  assert.deepEqual(legacyConstantUsers(cwd), ['reader.ts'])
})

test('the installed renderer locale-cookie entry uses the same Protocol writer', async () => {
  const [compatibility, protocol] = await Promise.all([
    import('../i18n/locale-cookie.mjs'),
    import('@mikka/protocol/locale-cookie'),
  ])
  assert.deepEqual(Object.keys(compatibility), ['localeCookies'])
  assert.equal(compatibility.localeCookies, protocol.localeCookies)
  assert.deepEqual(compatibility.localeCookies('en'), protocol.localeCookies('en', '/mikka'))
})
