import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

const OPENUI_DEP_PATTERN = /^(?:@openuidev\/|openui(?:[-_]|$))/i

const OPENUI_CODE_RULES = [
  {
    id: 'no-openui-import',
    regex: /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:@openuidev\/[^'"]+|openui(?:[-_/][^'"]*)?)['"]/i,
    message: 'OpenUI is retired (ADR 2026-11-25-remove-openui); replies must render Markdown across Web, Desktop, and iOS',
  },
  {
    id: 'no-openui-renderer-symbol',
    regex: /\b(?:renderOpenUi|parseOpenUi|openUiRenderer|OpenUiRenderer|openUiBlock|openuiLang)\b/,
    message: 'OpenUI rendering helpers must not be reintroduced (ADR 2026-11-25-remove-openui)',
  },
]

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

function findOpenUiDepViolations(manifests) {
  const violations = []
  for (const [manifestPath, raw] of Object.entries(manifests)) {
    const pkg = JSON.parse(raw)
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg[section] ?? {})) {
        if (OPENUI_DEP_PATTERN.test(name)) {
          violations.push({ file: manifestPath, section, dependency: name })
        }
      }
    }
  }
  return violations
}

function findOpenUiCodeViolations(files) {
  const violations = []
  for (const [filePath, rawSource] of Object.entries(files)) {
    const code = stripComments(rawSource)
    for (const rule of OPENUI_CODE_RULES) {
      if (rule.regex.test(code)) {
        violations.push({ file: filePath, rule: rule.id, message: rule.message })
      }
    }
  }
  return violations
}

function collectPackageManifests() {
  const manifests = {}
  const rootPkg = join(ROOT, 'package.json')
  if (existsSync(rootPkg)) manifests['package.json'] = readFileSync(rootPkg, 'utf8')
  for (const parent of ['apps', 'packages']) {
    const dir = join(ROOT, parent)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgPath = join(dir, entry.name, 'package.json')
      if (existsSync(pkgPath)) {
        manifests[`${parent}/${entry.name}/package.json`] = readFileSync(pkgPath, 'utf8')
      }
    }
  }
  return manifests
}

function collectRuntimeFiles(directories) {
  const collected = {}
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (/\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name) && !/(?:\.test\.|\.spec\.|\.db\.test\.)/.test(entry.name)) {
        const rel = relative(ROOT, fullPath).replaceAll('\\', '/')
        collected[rel] = readFileSync(fullPath, 'utf8')
      }
    }
  }
  for (const dir of directories) walk(join(ROOT, dir))
  return collected
}

test('ADR 2026-11-25-remove-openui: zero OpenUI dependencies exist in root, apps, or packages manifests', () => {
  const manifests = collectPackageManifests()
  assert.ok(Object.keys(manifests).length > 0, 'package manifests must be scanned')
  assert.deepEqual(findOpenUiDepViolations(manifests), [])
})

test('ADR 2026-11-25-remove-openui: runtime code across lib, packages, apps, and app has zero OpenUI imports or renderers', () => {
  const runtimeFiles = collectRuntimeFiles(['lib', 'packages', 'apps', 'app'])
  assert.ok(Object.keys(runtimeFiles).length > 0, 'runtime files must be scanned')
  assert.deepEqual(findOpenUiCodeViolations(runtimeFiles), [])
})

test('OpenUI retirement guard catches package deps, imports, and renderer symbols while allowing Markdown and ADR comments', () => {
  assert.deepEqual(
    findOpenUiDepViolations({
      'package.json': JSON.stringify({ dependencies: { '@openuidev/react-lang': '1.0.0', marked: '15.0.0' } }),
    }),
    [{ file: 'package.json', section: 'dependencies', dependency: '@openuidev/react-lang' }],
  )

  const synthetic = {
    'lib/bad-import.ts': 'import { parse } from "@openuidev/react-lang"',
    'apps/desktop/bad-render.ts': 'export function show(text: string) { return renderOpenUi(text) }',
    'lib/good-markdown.ts': [
      '// OpenUI retired per ADR 2026-11-25-remove-openui; use Markdown.',
      'export function renderReplyMarkdown(text: string) { return text }',
    ].join('\n'),
  }
  const violations = findOpenUiCodeViolations(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.rule}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'apps/desktop/bad-render.ts:no-openui-renderer-symbol',
      'lib/bad-import.ts:no-openui-import',
    ],
  )
})
