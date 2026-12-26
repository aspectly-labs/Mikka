import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import postcss from 'postcss'
import { repository } from './application-plugin.mjs'
import { needsOfficialUi, officialUi, uiFixture } from './application-test-build.mjs'
import { sharedStylePlugins } from './shared-styles.mjs'
import { sharedCssTargets } from './css-targets.mjs'

async function compile(overlay) {
  const from = overlay.application.styles
  return (await postcss(sharedStylePlugins(repository, { overlay })).process(await readFile(from, 'utf8'), { from })).css
}

test('shared CSS targets remain fixed across Web and desktop', () => {
  assert.deepEqual({ ...sharedCssTargets }, { chrome: 7274496, edge: 7274496, firefox: 7274496, safari: 1049600 })
})

test('the shared workspace stylesheet expands utilities before color conversion and preserves keyboard focus', { skip: needsOfficialUi }, async () => {
  const output = await compile(officialUi)
  assert.ok(!output.includes('@apply'))
  assert.ok(output.includes('*{border-color:var(--border)}'))
  assert.match(output, /:focus-visible\{[^}]*outline-color:var\(--ring\)/)
  for (const token of ['--border:', '--foreground:', '--ring:', '--text-sm:', '--font-sans:']) {
    assert.ok(output.includes(token), token)
  }
  assert.ok(output.includes('@supports (color:lab(0% 0 0))'))
  assert.equal(output, await compile(officialUi))
})

test('Tailwind follows declared UI and pattern sources inside a gitignored checkout', async t => {
  const fixture = await uiFixture({
    'packages/ui/src/workspace.css': '@import "tailwindcss" source(none);\n@source "./";\n@source "../../patterns/src";\n',
    'packages/ui/src/widget.tsx': '<div className="m-[31345px]" />',
    'packages/patterns/src/screen.tsx': '<div className="w-[31339px]" />',
    'packages/client/src/ignore.ts': 'export const unrelated = "gap-[31347px]"',
  })
  t.after(fixture.cleanup)
  const output = await compile(fixture.overlay())
  assert.ok(output.includes('31345px'))
  assert.ok(output.includes('31339px'))
  assert.ok(!output.includes('31347px'))
})
