// Static export-boundary guard for all workspace packages under packages/*/package.json.
// Enforces explicit subpath exports (no wildcards), blocks leaking internal test files or
// parent/private paths, and verifies every declared export target resolves inside its package.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import test from 'node:test'

const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/|__mocks__\/)|(?:\.(?:test|spec|node-test|db\.test)\.[cm]?[jt]sx?$)/
const PRIVATE_TARGET_RE = /(?:^|\/)(?:scripts\/|node_modules\/|\.git(?:\/|$)|internal\/|private\/)/

function collectTargetStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value)
    return out
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const child of Object.values(value)) collectTargetStrings(child, out)
  }
  return out
}

function auditPackageExports(manifestPath, manifest, { checkExists = true, rootDir = process.cwd() } = {}) {
  const violations = []
  const exportsField = manifest?.exports
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    violations.push({ file: manifestPath, subpath: '(root)', rule: 'exports-object-required' })
    return violations
  }

  const keys = Object.keys(exportsField)
  if (!keys.length) {
    violations.push({ file: manifestPath, subpath: '(root)', rule: 'exports-non-empty' })
    return violations
  }

  const pkgDir = resolve(rootDir, dirname(manifestPath))
  for (const [subpath, targetSpec] of Object.entries(exportsField)) {
    if (subpath !== '.' && !subpath.startsWith('./')) {
      violations.push({ file: manifestPath, subpath, rule: 'invalid-subpath-prefix' })
    }
    if (subpath.includes('*')) {
      violations.push({ file: manifestPath, subpath, rule: 'wildcard-subpath-forbidden' })
    }
    if (subpath.includes('..')) {
      violations.push({ file: manifestPath, subpath, rule: 'traversal-subpath-forbidden' })
    }
    if (TEST_FILE_RE.test(subpath) || PRIVATE_TARGET_RE.test(subpath)) {
      violations.push({ file: manifestPath, subpath, rule: 'private-or-test-subpath-forbidden' })
    }

    const targets = collectTargetStrings(targetSpec)
    if (!targets.length) {
      violations.push({ file: manifestPath, subpath, rule: 'missing-export-target' })
      continue
    }

    for (const target of targets) {
      if (target.includes('*')) {
        violations.push({ file: manifestPath, subpath, target, rule: 'wildcard-target-forbidden' })
        continue
      }
      if (!target.startsWith('./') || target.includes('..')) {
        violations.push({ file: manifestPath, subpath, target, rule: 'non-local-target-forbidden' })
        continue
      }
      if (TEST_FILE_RE.test(target) || PRIVATE_TARGET_RE.test(target)) {
        violations.push({ file: manifestPath, subpath, target, rule: 'private-or-test-target-forbidden' })
        continue
      }
      const resolvedTarget = resolve(pkgDir, target)
      const rel = relative(pkgDir, resolvedTarget)
      if (rel.startsWith('..') || rel === '') {
        violations.push({ file: manifestPath, subpath, target, rule: 'target-escapes-package' })
        continue
      }
      if (checkExists && !existsSync(resolvedTarget)) {
        violations.push({ file: manifestPath, subpath, target, rule: 'missing-target-file' })
      }
    }
  }

  return violations
}

function workspacePackageManifests() {
  return execFileSync('git', ['ls-files', 'packages/*/package.json'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
}

test('all packages/*/package.json manifests declare valid, non-wildcard, existing local exports', () => {
  const manifests = workspacePackageManifests()
  assert.ok(manifests.length > 0, 'expected at least one workspace package manifest')
  const violations = []
  for (const manifestPath of manifests) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    violations.push(...auditPackageExports(manifestPath, manifest, { checkExists: true }))
  }
  assert.deepEqual(violations, [])
})

test('auditPackageExports rejects wildcard exports, test/private leaks, traversal, and missing files', () => {
  const badManifest = {
    name: '@mikka/example',
    exports: {
      '.': './src/index.ts',
      './*': './src/*.ts',
      './leak-test': './src/foo.test.ts',
      './leak-internal': './src/internal/secret.ts',
      './leak-scripts': './scripts/build.mjs',
      './escape': '../other/index.ts',
      './missing': './src/does-not-exist-anywhere.ts',
    },
  }
  const rules = auditPackageExports('packages/protocol/package.json', badManifest, { checkExists: true })
    .map(v => `${v.subpath}:${v.rule}`)
    .sort((a, b) => a.localeCompare(b))
  assert.deepEqual(rules, [
    './*:wildcard-subpath-forbidden',
    './*:wildcard-target-forbidden',
    './escape:non-local-target-forbidden',
    './leak-internal:private-or-test-target-forbidden',
    './leak-scripts:private-or-test-target-forbidden',
    './leak-test:private-or-test-target-forbidden',
    './missing:missing-target-file',
  ])
})

test('auditPackageExports supports conditional export objects and rejects missing exports field', () => {
  assert.deepEqual(
    auditPackageExports('packages/example/package.json', { name: '@mikka/example' }, { checkExists: false }),
    [{ file: 'packages/example/package.json', subpath: '(root)', rule: 'exports-object-required' }],
  )
  assert.deepEqual(
    auditPackageExports(
      'packages/protocol/package.json',
      {
        name: '@mikka/protocol',
        exports: {
          '.': { types: './src/index.ts', import: './src/index.ts' },
        },
      },
      { checkExists: true },
    ),
    [],
  )
})
