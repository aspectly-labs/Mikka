// Web and desktop compile Mikka-frontend separately. Even a mounted checkout must stay untracked.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative, sep } from 'node:path'
import test from 'node:test'

const overlay = relative(process.cwd(), process.env.MIKKA_UI_OVERLAY_DIR?.trim() || '.hosted-ui').split(sep).join('/')
const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--exclude=/' + overlay + '/', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter(Boolean)
/** An import of `prefix` in any form: static, dynamic, require or re-export. */
const imports = (prefix, text) => new RegExp(`(?:\\bfrom|\\bimport\\s*\\(?|\\brequire\\()\\s*['"\`]${prefix}`).test(text)
const sources = tracked.filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file) && !/^(?:docs|plans)\//.test(file))

test('no interface source, stylesheet, font, or legacy apps/mobile tree exists in public Mikka', () => {
  assert.deepEqual(tracked.filter(file => file.startsWith('apps/mobile/')), [])
  assert.deepEqual(tracked.filter(file => /\.(?:jsx|tsx|css|scss|sass|less|woff2?|ttf|otf)$/.test(file)), [])
})

test('no components/ or hooks/ tree: base components and interface hooks live in the official UI checkout', () => {
  assert.deepEqual(tracked.filter(file => /^(?:components|hooks|app\/fonts)\//.test(file)), [])
})

test('the retired @ui-slot/ seam is not imported again', () => {
  // The build's tests import the seam only to show the build refuses it.
  assert.deepEqual(sources.filter(file => file !== 'apps/frontend/scripts/application-plugin.test.mjs' && imports('@ui-slot/', readFileSync(file, 'utf8'))), [])
})

test('the backend has no runtime imports of the frontend workspace', () => {
  // Runtime code here must work without the checkout; only the code that builds or tests the official UI may reach it.
  const glue = /^(?:apps\/(?:frontend|desktop)\/scripts\/|packages\/config\/eslint\.test\.mjs$|lib\/ui-overlay\.|tests\/byos-application\.test\.mjs$|scripts\/no-public-ui\.test\.mjs$)/
  assert.deepEqual(sources.filter(file => !glue.test(file) && imports('(?:@hosted/|@mikka/(?:patterns|ui|client)\\b)', readFileSync(file, 'utf8'))), [])
})

test('no paid component library is a dependency or an import here', () => {
  const paid = /['"`](?:@affectui|@beui(?:-pro)?|@collectui\/(?!bdui['"`])|@boardui)\b/
  assert.deepEqual(sources.filter(file => file !== 'scripts/no-public-ui.test.mjs' && paid.test(readFileSync(file, 'utf8'))), [])
  for (const manifest of tracked.filter(file => /(?:^|\/)package\.json$/.test(file))) {
    const { dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.deepEqual(Object.keys({ ...dependencies, ...devDependencies }).filter(name => /^@(?:affectui|beui|boardui)\b/.test(name)), [], manifest)
  }
})

test('retired UI component libraries (@heroui/*, @shadcn/react) are not dependencies or imports here', () => {
  const retired = /['"`](?:@heroui(?:\/|['"`])|@shadcn\/react(?:\/|['"`]))/
  const allowSelf = new Set(['scripts/no-public-ui.test.mjs', 'scripts/ui-policy.test.mjs'])
  assert.deepEqual(sources.filter(file => !allowSelf.has(file) && retired.test(readFileSync(file, 'utf8'))), [])
  for (const manifest of tracked.filter(file => /(?:^|\/)package\.json$/.test(file))) {
    const { dependencies = {}, devDependencies = {}, optionalDependencies = {}, peerDependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.deepEqual(
      Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies, ...peerDependencies }).filter(name => /^@heroui(?:\/|$)|^@shadcn\/react(?:\/|$)/.test(name)),
      [],
      manifest,
    )
  }
})
