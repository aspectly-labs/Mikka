import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BASELINE_PATH,
  DEFAULT_THRESHOLDS,
  SCAN_ROOTS,
  auditAntiBloat,
  buildBaselineFromScan,
  countLines,
  inspectAntiBloatSource,
  isProductionSourcePath,
  parseBaseArg,
  productionSourceFiles,
  resolveRatchetBase,
  runAntiBloatPolicy,
  scanAntiBloatRepository,
  summarizeSubsystemHeatmap,
  validateBaselineSchema,
} from './anti-bloat-policy.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const POLICY_SCRIPT = fileURLToPath(new URL('./anti-bloat-policy.mjs', import.meta.url))

function makeLines(count, prefix = 'export const x') {
  return `${Array.from({ length: count }, (_, idx) => `${prefix}_${idx} = ${idx}`).join('\n')}\n`
}

function makeFunctionOfLines(name, totalLines) {
  const bodyCount = Math.max(0, totalLines - 2)
  const body = Array.from({ length: bodyCount }, (_, idx) => `  const v${idx} = ${idx}`).join('\n')
  return `export function ${name}() {\n${body ? `${body}\n` : ''}}\n`
}

function makeNestedFunction(name, depth) {
  const open = Array.from({ length: depth }, (_, i) => `${'  '.repeat(i + 1)}if (cond${i}) {`).join('\n')
  const close = Array.from({ length: depth }, (_, i) => `${'  '.repeat(depth - i)}}`).join('\n')
  return `export function ${name}(cond0: boolean, cond1: boolean, cond2: boolean, cond3: boolean, cond4: boolean, cond5: boolean) {\n${open}\n${'  '.repeat(depth + 1)}return true\n${close}\n  return false\n}\n`
}

function createGitFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mikka-anti-bloat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  const write = (rel, content) => {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  const commit = msg => {
    git('add', '-A')
    git('commit', '-q', '-m', msg)
  }
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GITHUB_') && k !== 'CI'),
  )
  const run = (args = [], extraEnv = {}) =>
    spawnSync(process.execPath, [POLICY_SCRIPT, ...args], { cwd: root, encoding: 'utf8', env: { ...cleanEnv, ...extraEnv } })
  return { root, git, write, commit, run }
}

test('countLines and isProductionSourcePath follow POSIX line counts and production source scoping', () => {
  assert.deepEqual(SCAN_ROOTS, ['lib', 'app', 'packages/daemon/src', 'packages/protocol/src', 'apps/desktop/src'])
  assert.equal(countLines(''), 0)
  assert.equal(countLines('const a = 1'), 1)
  assert.equal(countLines('const a = 1\n'), 1)
  assert.equal(countLines('a\nb\n'), 2)
  assert.equal(countLines('a\r\nb\r\n'), 2)
  assert.equal(countLines('a\nb'), 2)

  assert.equal(isProductionSourcePath('lib/cloud-computer/thread-machines.ts'), true)
  assert.equal(isProductionSourcePath('lib/schedules/claim-child.mts'), true)
  assert.equal(isProductionSourcePath('lib/eve/host-authorization.mjs'), true)
  assert.equal(isProductionSourcePath('app/api/v1/threads/route.ts'), true)
  assert.equal(isProductionSourcePath('app/page.tsx'), true)
  assert.equal(isProductionSourcePath('apps/desktop/src/preload/index.ts'), true)
  assert.equal(isProductionSourcePath('packages/daemon/src/mikka-mcp.mjs'), true)
  assert.equal(isProductionSourcePath('packages/protocol/src/device.ts'), true)
  assert.equal(isProductionSourcePath('apps/desktop/build/config.ts'), false)
  assert.equal(isProductionSourcePath('packages/daemon/src/adapters/acp.node-test.ts'), false)
  assert.equal(isProductionSourcePath('packages/protocol/src/test-fixtures/subscription.ts'), false)
  assert.equal(isProductionSourcePath('lib/foo.test.ts'), false)
  assert.equal(isProductionSourcePath('lib/foo.db.test.ts'), false)
  assert.equal(isProductionSourcePath('lib/foo.test.mjs'), false)
  assert.equal(isProductionSourcePath('app/foo.spec.tsx'), false)
  assert.equal(isProductionSourcePath('lib/platform/window.d.ts'), false)
  assert.equal(isProductionSourcePath('lib/captures/poster-binary.d.mts'), false)
  assert.equal(isProductionSourcePath('lib/generated/client.ts'), false)
  assert.equal(isProductionSourcePath('app/node_modules/pkg/index.ts'), false)
  assert.equal(isProductionSourcePath('scripts/anti-bloat-policy.mjs'), false)
  assert.equal(isProductionSourcePath('tests/helper.ts'), false)
  assert.equal(parseBaseArg(['--base', 'origin/main']), 'origin/main')
  assert.equal(parseBaseArg(['--base=HEAD~1']), 'HEAD~1')
  assert.equal(parseBaseArg([]), '')
})

test('Invariant 1 (file line cap <= 450): accepts 450 lines and flags 451 lines', () => {
  const ok = inspectAntiBloatSource('lib/exact.ts', makeLines(450))
  assert.equal(ok.lineCount, 450)
  assert.equal(ok.exceedsFileCap, false)

  const bad = inspectAntiBloatSource('lib/monolith.ts', makeLines(451))
  assert.equal(bad.lineCount, 451)
  assert.equal(bad.exceedsFileCap, true)
})

test('Invariant 2 (function length <= 120 & nesting depth <= 5): positive, negative, else-if chains, try/catch, and independent nested functions', () => {
  const okFn = inspectAntiBloatSource('lib/ok-fn.ts', makeFunctionOfLines('exactLen', 120))
  assert.deepEqual(okFn.longFunctions, [])

  const badFn = inspectAntiBloatSource('lib/bad-fn.ts', makeFunctionOfLines('tooLong', 121))
  assert.equal(badFn.longFunctions.length, 1)
  assert.equal(badFn.longFunctions[0].key, 'lib/bad-fn.ts::tooLong')
  assert.equal(badFn.longFunctions[0].lineCount, 121)

  const okDepth = inspectAntiBloatSource('lib/ok-depth.ts', makeNestedFunction('depthFive', 5))
  assert.deepEqual(okDepth.deepFunctions, [])

  const badDepth = inspectAntiBloatSource('lib/bad-depth.ts', makeNestedFunction('depthSix', 6))
  assert.equal(badDepth.deepFunctions.length, 1)
  assert.equal(badDepth.deepFunctions[0].key, 'lib/bad-depth.ts::depthSix')
  assert.equal(badDepth.deepFunctions[0].maxDepth, 6)

  // Chained `else if` branches stay at depth 1 (must NOT inflate nesting depth).
  const elseIfChain = inspectAntiBloatSource(
    'lib/else-if.ts',
    `
    export function classify(code: number) {
      if (code === 1) return 'a'
      else if (code === 2) return 'b'
      else if (code === 3) return 'c'
      else if (code === 4) return 'd'
      else if (code === 5) return 'e'
      else if (code === 6) return 'f'
      else if (code === 7) return 'g'
      else return 'z'
    }
    `,
  )
  assert.deepEqual(elseIfChain.deepFunctions, [])

  // Nested function resets depth independently; a depth-4 outer with a depth-3 inner passes.
  const nestedReset = inspectAntiBloatSource(
    'lib/nested-reset.ts',
    `
    export function outer(a: boolean, b: boolean, c: boolean, d: boolean) {
      if (a) {
        for (const x of [1, 2]) {
          try {
            if (b) {
              const inner = () => {
                if (c) {
                  while (d) {
                    if (x > 0) return x
                  }
                }
                return 0
              }
              return inner()
            }
          } catch (err) {
            throw err
          }
        }
      }
      return 0
    }
    `,
  )
  assert.deepEqual(nestedReset.deepFunctions, [])

  // Duplicate violating callback names inside one file are deterministically disambiguated (#2).
  const longBody = Array.from({ length: 122 }, (_, i) => `    const a${i} = ${i}`).join('\n')
  const duplicateCallbacks = inspectAntiBloatSource(
    'lib/dup-callbacks.ts',
    `
    declare function tx(fn: () => void): void
    export function run() {
      tx(() => {\n${longBody}\n      })
      tx(() => {\n${longBody}\n      })
    }
    `,
  )
  assert.deepEqual(
    duplicateCallbacks.longFunctions.map(fn => fn.key),
    [
      'lib/dup-callbacks.ts::run',
      'lib/dup-callbacks.ts::run.<callback:tx>',
      'lib/dup-callbacks.ts::run.<callback:tx>#2',
    ],
  )
})

test('Invariant 3 (silent-catch): flags undocumented empty/trivial try-catch and Promise .catch; honors valid // boundary-fallback: reasons and rejects trivial/spoofed comments', () => {
  const bad = inspectAntiBloatSource(
    'lib/silent-bad.ts',
    `
    export async function badExamples(p: Promise<unknown>, log: (e: unknown) => void) {
      try { await p } catch {}
      try { await p } catch (err) { ; }
      try { await p } catch { return }
      try { await p } catch { return null }
      try { await p } catch { return undefined }
      try { await p } catch { return void 0 }
      try { await p } catch { return [] as string[] }
      try { await p } catch { return false }
      await p.catch(() => {})
      await p.catch(() => null)
      await p.catch(() => undefined)
      await p.catch(() => void 0)
      await p.catch(() => [])
      await p.catch(() => false)
      await p.catch(function () { return null })

      // Trivial or empty boundary-fallback reasons must still fail:
      // boundary-fallback:
      try { await p } catch {}
      // boundary-fallback: todo
      try { await p } catch { return null }
      // boundary-fallback: best effort
      await p.catch(() => undefined)

      // String literal spoof must NOT bypass AST comment detection:
      const fake = '// boundary-fallback: fake comment inside string literal'
      try { log(fake) } catch {}

      // Distant comment far above the catch must NOT satisfy adjacency:
      // boundary-fallback: unrelated comment from earlier block
      const filler1 = 1
      const filler2 = 2
      try { log(filler1 + filler2) } catch {}
    }
    `,
  )
  assert.equal(bad.silentCatches.length, 20, `expected 20 silent catches, got ${bad.silentCatches.length}`)
  assert.equal(bad.silentCatches.filter(item => item.invalidReason).length, 3)

  const good = inspectAntiBloatSource(
    'lib/silent-good.ts',
    `
    export async function goodExamples(p: Promise<unknown>, log: (e: unknown) => void) {
      // Observed/logged or re-thrown catches are valid without boundary-fallback:
      try { await p } catch (err) { log(err); return null }
      try { await p } catch (err) { throw new Error('boom', { cause: err }) }
      try { await p } catch { return { ok: false, error: 'failed' } }
      await p.catch(err => { log(err); return null })

      // Valid // boundary-fallback: above catch clause:
      try {
        await p
      }
      // boundary-fallback: external webhook endpoint is optional telemetry
      catch {
        return null
      }

      // Valid // boundary-fallback: inside catch block:
      try {
        await p
      } catch {
        // boundary-fallback: stream reader may already be closed during abort
      }

      // Valid inline /* boundary-fallback: ... */ block comment:
      try { await p } catch { /* boundary-fallback: invalid user JSON yields null parse result */ return null }

      // Valid comment immediately above single-line try/catch:
      // boundary-fallback: browser storage quota failure degrades to memory cache
      try { await p } catch { return false }

      // Valid comment immediately above Promise .catch(...) call and multiline chain:
      // boundary-fallback: ROLLBACK error must not mask primary transaction failure
      await p.catch(() => undefined)

      // boundary-fallback: best-effort cleanup of ephemeral temp socket
      await p
        .then(() => undefined)
        .catch(() => {})

      await p.catch(() => {
        // boundary-fallback: cancellation race on closed readable stream
        return []
      })
    }
    `,
  )
  assert.deepEqual(good.silentCatches, [])
})

test('Invariant 3 Round 2 hardening: blocks promise .catch/.then comment-scoping spoofs, 2-arg .then silent rejections, void e, nested empty blocks, and return null!', () => {
  // 1. P1 #1 — Comment-scoping spoofs that MUST FAIL:
  const spoofs = inspectAntiBloatSource(
    'lib/comment-spoofs.ts',
    `
    export async function spoofAttempts(p: Promise<unknown>, work: () => void) {
      // (a) Inner try/catch comment inside .then() MUST NOT excuse outer .catch(() => {}):
      await p
        .then(() => {
          try { work() } catch { /* boundary-fallback: inner optional step failure */ }
        })
        .catch(() => {})

      // (b) Comment inside .then() callback body MUST NOT excuse outer .catch(() => {}):
      await p
        .then(() => {
          // boundary-fallback: comment inside earlier .then callback
          return 1
        })
        .catch(() => {})

      // (c) Single top-of-chain comment MUST NOT excuse a second downstream .catch(() => {}):
      // boundary-fallback: excuses only the first catch in the chain
      await p.catch(() => {}).then(x => x).catch(() => {})

      // (d) Comment inside 1st arg of .then(onOk, onRejected) MUST NOT excuse 2nd arg:
      await p.then(
        () => {
          // boundary-fallback: comment inside fulfillment callback
          return 1
        },
        () => null,
      )

      // (e) Inner try/catch comment inside outer tryBlock MUST NOT excuse outer catch {}:
      try {
        try { work() } catch { /* boundary-fallback: inner real reason */ }
      } catch {}

      // (f) Same-line multi-statement comment MUST NOT excuse second statement:
      // boundary-fallback: excuses only first statement
      p.catch(() => {}); p.catch(() => {})

      // (g) Trailing comment after second chained .catch MUST NOT excuse first .catch:
      await p.catch(() => {}).catch(() => {}) // boundary-fallback: trailing comment applies only to final catch
    }
    `,
  )
  assert.equal(
    spoofs.silentCatches.length,
    7,
    `expected all 7 comment-scoping spoofs to be flagged, got ${spoofs.silentCatches.length}: ${JSON.stringify(spoofs.silentCatches)}`,
  )

  // 2. P1 #2 — Silent-catch bypass forms that MUST FAIL:
  const bypasses = inspectAntiBloatSource(
    'lib/silent-bypasses.ts',
    `
    export async function bypassAttempts(p: Promise<unknown>) {
      // 2-arg .then(onFulfilled, onRejected) silent handlers:
      await p.then(v => v, () => {})
      await p.then(v => v, () => null)
      await p.then(v => v, () => undefined)
      await p.then(v => v, () => [])
      await p.then(v => v, () => false)
      await p.then(undefined, () => null)

      // No-op catch bodies & NonNullExpression returns:
      try { await p } catch (e) { void e }
      try { await p } catch { void 0 }
      try { await p } catch { undefined }
      try { await p } catch { {} }
      try { await p } catch { { ; } }
      try { await p } catch (e) { void e; return null }
      try { await p } catch { { return null } }
      try { await p } catch { return null! }
      try { await p } catch { return ([] as string[])! }
      await p.catch(e => void e)
      await p.catch(() => null!)
    }
    `,
  )
  assert.equal(
    bypasses.silentCatches.length,
    17,
    `expected all 17 silent-catch bypasses to be flagged, got ${bypasses.silentCatches.length}: ${JSON.stringify(bypasses.silentCatches)}`,
  )

  // 3. Legitimate non-silent / properly documented patterns that MUST PASS:
  const legit = inspectAntiBloatSource(
    'lib/silent-legit.mjs',
    `
    export async function legitPatterns(p, log) {
      // Side-effecting void calls are NOT silent catches:
      try { await p } catch (e) { void log(e) }
      await p.catch(e => void log(e))
      // Non-function 2nd arg to .then does not swallow rejections:
      await p.then(v => v, undefined)
      // Properly scoped boundary-fallback on 2-arg .then rejection handler:
      await p.then(
        v => v,
        // boundary-fallback: optional DNS lookup failure degrades to empty list
        () => [],
      )
      // Top-of-statement boundary-fallback on single-handler 2-arg .then:
      // boundary-fallback: optional metadata lookup failure returns null
      await p.then(v => v, () => null)
      // Chained .catch where each handler carries its own scoped boundary-fallback:
      await p
        // boundary-fallback: primary cache miss falls back cleanly
        .catch(() => null)
        .then(x => x)
        // boundary-fallback: secondary telemetry flush is best-effort
        .catch(() => {})
    }
    `,
  )
  assert.deepEqual(legit.silentCatches, [])
})

test('validateBaselineSchema rejects loosened thresholds, unsorted keys, and invalid values while accepting optional summary/boundaryFallbacks', () => {
  const legacyValid = {
    version: 1,
    thresholds: { ...DEFAULT_THRESHOLDS },
    fileLines: { 'lib/a.mjs': 500, 'lib/b.mts': 600, 'lib/c.ts': 700 },
    functionLines: { 'lib/a.mjs::big': 150 },
    functionNesting: { 'lib/b.mts::deep': 6 },
    silentCatches: { 'lib/c.ts': 2 },
  }
  assert.deepEqual(validateBaselineSchema(legacyValid), [])

  const valid = {
    ...legacyValid,
    summary: { filesScanned: 3, totalProductionLines: 1800 },
    boundaryFallbacks: { 'lib/c.ts': 1 },
  }
  assert.deepEqual(validateBaselineSchema(valid), [])

  const loosened = { ...valid, thresholds: { ...DEFAULT_THRESHOLDS, maxFileLines: 500 } }
  assert.ok(validateBaselineSchema(loosened).some(p => p.includes('thresholds.maxFileLines')))

  const unsorted = { ...valid, fileLines: { 'lib/b.ts': 600, 'lib/a.ts': 500 } }
  assert.ok(validateBaselineSchema(unsorted).some(p => p.includes('keys must be sorted')))

  const belowCap = { ...valid, fileLines: { 'lib/a.ts': 450 } }
  assert.ok(validateBaselineSchema(belowCap).some(p => p.includes('must be an integer >= 451')))

  const badSummary = { ...valid, summary: { filesScanned: 3, totalProductionLines: -1 } }
  assert.ok(validateBaselineSchema(badSummary).some(p => p.includes('summary.totalProductionLines')))

  const badFallbacks = { ...valid, boundaryFallbacks: { 'lib/c.ts': 0 } }
  assert.ok(validateBaselineSchema(badFallbacks).some(p => p.includes('boundaryFallbacks["lib/c.ts"]')))
})

test('runtime debt is measured from Git, never added to the writable lib/app baseline', t => {
  const f = createGitFixture(t)
  const daemon = 'packages/daemon/src/legacy.ts'
  const desktop = 'apps/desktop/src/preload/index.ts'
  const protocol = 'packages/protocol/src/a schema.mts'
  f.write('lib/clean.ts', makeLines(1))
  f.write(daemon, makeLines(451))
  f.write(desktop, 'try { use() } catch {}\n')
  f.write(protocol, makeFunctionOfLines('parseInput', 121))
  f.write('apps/desktop/src/locale.ts', "export const title = '测试⚡'\n")
  f.write('packages/daemon/src/demo.node-test.ts', makeLines(500))
  const wrote = f.run(['--write-baseline'])
  assert.equal(wrote.status, 0, wrote.stderr)
  assert.match(wrote.stdout, /scanned 5 files in \d+ms/)
  const saved = readFileSync(join(f.root, BASELINE_PATH), 'utf8')
  assert.deepEqual(JSON.parse(saved).summary, { filesScanned: 1, totalProductionLines: 1 })
  assert.match(f.run().stderr, /cannot read runtime sources from HEAD/)
  f.commit('real runtime sources with pre-existing debt')
  const base = f.git('rev-parse', 'HEAD').trim()

  // No origin/main: uncommitted edits must still be checked against HEAD.
  f.write(daemon, makeLines(452))
  f.write(desktop, 'try { use() } catch {}\ntry { again() } catch {}\n')
  f.write(protocol, makeFunctionOfLines('parseInput', 122))
  f.write('apps/desktop/src/new.mjs', 'void Promise.allSettled(tasks)\n')
  f.write('packages/daemon/src/deep.ts', makeNestedFunction('deep', 6))
  f.write('packages/daemon/src/padding.ts', 'try { use() } catch { /* boundary-fallback: a platform API may be missing */ }\n')
  assert.equal(f.run(['--write-baseline']).status, 0)
  assert.equal(readFileSync(join(f.root, BASELINE_PATH), 'utf8'), saved)
  const bad = f.run(['--json'])
  assert.equal(bad.status, 1)
  const { problems } = JSON.parse(bad.stdout)
  for (const section of ['fileLines', 'functionLines', 'functionNesting', 'silentCatches', 'boundaryFallbacks', 'discardedAllSettled']) {
    assert.ok(problems.some(problem => problem.includes(section)), problems.join('\n'))
  }

  for (const path of ['apps/desktop/src/new.mjs', 'packages/daemon/src/deep.ts', 'packages/daemon/src/padding.ts']) {
    rmSync(join(f.root, path))
  }
  f.write(daemon, makeLines(450))
  f.write(desktop, 'use()\n')
  f.write(protocol, makeFunctionOfLines('parseInput', 120))
  f.commit('remove runtime debt without writing a baseline')
  const good = f.run(['--json', '--base', base])
  assert.equal(good.status, 0, good.stdout + good.stderr)
  const { summary } = JSON.parse(good.stdout)
  assert.equal(summary.filesScanned, 5)
  assert.equal(summary.totalProductionLinesDelta, -2)
  assert.equal(summary.monolithFiles, 0)
  assert.equal(summary.silentCatches, 0)
  f.write(daemon, makeLines(451))
  f.commit('regression after cleanup')
  f.git('update-ref', 'refs/remotes/origin/main', 'HEAD^')
  assert.match(f.run().stderr, /cannot add packages\/daemon\/src\/legacy.ts to fileLines/)
})

test('LOC delta uses the same source revision across parallel reductions and runtime edits', t => {
  const f = createGitFixture(t)
  f.write('lib/old.ts', makeLines(6))
  f.write('app/live.ts', makeLines(1))
  f.write('packages/daemon/src/live.ts', makeLines(2))
  assert.equal(f.run(['--write-baseline']).status, 0)
  f.commit('before batch')
  rmSync(join(f.root, 'lib/old.ts'))
  f.commit('merge reduction without ratcheting shared totals')
  f.write('packages/daemon/src/live.ts', makeLines(5))
  const next = f.run(['--base', 'HEAD', '--json'])
  assert.equal(next.status, 0, next.stderr)
  const report = JSON.parse(next.stdout)
  assert.equal(report.baselineTotalProductionLines, 3)
  assert.equal(report.totalProductionLines, 6)
  assert.equal(report.totalProductionLinesDelta, 3)
  const unresolved = f.run(['--base', 'missing-base', '--json'])
  assert.equal(unresolved.status, 1)
  assert.equal(JSON.parse(unresolved.stdout).totalProductionLinesDelta, null)
})

test('shrink-only baseline lifecycle, --write-baseline, git monotonicity, diverged branch merge-base, and shallow PR fail-closed', t => {
  const f = createGitFixture(t)
  f.write('lib/legacy.ts', `${makeLines(460)}export function ok() { try { return 1 } catch {} }\n`)
  f.write('lib/clean.ts', 'export const clean = 1\n')
  f.write('lib/ignored.test.ts', `${makeLines(500)}export function testHelper() { try { return 1 } catch {} }\n`)
  f.write('lib/generated/gen.ts', `${makeLines(500)}\n`)

  // Generate exact baseline via --write-baseline.
  const wrote = f.run(['--write-baseline'])
  assert.equal(wrote.status, 0, wrote.stderr)
  assert.equal(f.run().status, 0)

  const initialBaseline = JSON.parse(readFileSync(join(f.root, BASELINE_PATH), 'utf8'))
  assert.equal(initialBaseline.fileLines['lib/legacy.ts'], 461)
  assert.equal(initialBaseline.silentCatches['lib/legacy.ts'], 1)
  assert.deepEqual(initialBaseline.boundaryFallbacks, {})
  assert.deepEqual(initialBaseline.summary, { filesScanned: 2, totalProductionLines: 462 })
  assert.equal(initialBaseline.fileLines['lib/ignored.test.ts'], undefined)
  assert.equal(initialBaseline.fileLines['lib/generated/gen.ts'], undefined)
  assert.deepEqual(productionSourceFiles(f.root), ['lib/clean.ts', 'lib/legacy.ts'])

  const directScan = scanAntiBloatRepository(f.root)
  assert.equal(directScan.filesScanned, 2)
  assert.equal(directScan.totalProductionLines, 462)
  assert.equal(directScan.results.find(r => r.file === 'lib/legacy.ts')?.lineCount, 461)

  f.commit('base with initial anti-bloat baseline')
  f.git('branch', '-M', 'main')
  f.git('update-ref', 'refs/remotes/origin/main', 'main')
  const forkSha = f.git('rev-parse', 'main').trim()

  // 1. Adding a new monolith, new long fn, new deep fn, or new silent catch fails immediately.
  f.write('lib/new-bad.ts', `${makeLines(451)}${makeNestedFunction('deepNew', 6)}`)
  const newBad = f.run()
  assert.equal(newBad.status, 1)
  assert.match(newBad.stderr, /lib\/new-bad\.ts: .* exceeds maxFileLines \(450\)/)
  assert.match(newBad.stderr, /function `deepNew` has nesting depth 6 \(cap 5\)/)
  rmSync(join(f.root, 'lib/new-bad.ts'))

  // 2. Growing a baselined file by +1 line fails immediately.
  f.write('lib/legacy.ts', `${makeLines(461)}export function ok() { try { return 1 } catch {} }\n`)
  const grew = f.run()
  assert.equal(grew.status, 1)
  assert.match(grew.stderr, /lib\/legacy\.ts: 462 lines exceeds shrink-only baseline \(461\)/)

  // 3. Attempting to bump the baseline to cover growth fails git-base monotonicity!
  f.run(['--write-baseline'])
  const bumped = f.run(['--base', 'origin/main'])
  assert.equal(bumped.status, 1)
  assert.match(bumped.stderr, /fileLines entry lib\/legacy\.ts increased from 461 to 462; anti-bloat baseline is shrink-only/)

  // Restore committed baseline (461) before testing downward shrink enforcement.
  f.git('checkout', '--', BASELINE_PATH)

  // 4. Shrinking legacy file and removing silent catch passes default CI without touching the shared
  //    baseline (so parallel shrinking PRs batch in Mergify without conflicts), while --strict-ratchet
  //    flags stale entries until --write-baseline tightens the floor.
  f.write('lib/legacy.ts', `${makeLines(456)}export function ok() {\n  try { return 1 }\n  catch (err) { throw err }\n}\n`)
  const batchFriendlyPass = f.run(['--base', 'origin/main'])
  assert.equal(batchFriendlyPass.status, 0, batchFriendlyPass.stderr)
  assert.match(batchFriendlyPass.stdout, /2 ratchetable via --write-baseline/)
  const stale = f.run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /stale fileLines entry lib\/legacy\.ts shrunk from 461 to 460/)
  assert.match(stale.stderr, /stale silentCatches entry lib\/legacy\.ts shrunk from 1 to 0/)

  // Updating baseline downward passes BOTH default and --strict-ratchet cleanly!
  f.run(['--write-baseline'])
  const shrunkPass = f.run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(shrunkPass.status, 0, shrunkPass.stderr)
  const shrunkBaseline = JSON.parse(readFileSync(join(f.root, BASELINE_PATH), 'utf8'))
  assert.equal(shrunkBaseline.fileLines['lib/legacy.ts'], 460)
  assert.equal(shrunkBaseline.silentCatches['lib/legacy.ts'], undefined)

  // 5. Commit shrink on main; a diverged feature branch forked before main's shrink still passes against origin/main via merge-base,
  //    BOTH via `--base origin/main` AND via `pull_request` event payload (`base.sha = mainTipSha`).
  f.commit('main shrinks legacy file')
  const mainTipSha = f.git('rev-parse', 'main').trim()
  f.git('update-ref', 'refs/remotes/origin/main', 'main')
  f.git('checkout', '-q', '-b', 'feature-diverged', forkSha)
  f.write('lib/feature.ts', 'export const ok = true\n')
  f.commit('feature adds clean file')
  const diverged = f.run(['--base', 'origin/main'])
  assert.equal(diverged.status, 0, diverged.stderr)

  const prEventFile = join(f.root, '.git', 'pr-diverged-event.json')
  writeFileSync(prEventFile, JSON.stringify({ pull_request: { base: { sha: mainTipSha } } }))
  const resolvedPrBase = resolveRatchetBase(f.root, {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: prEventFile,
  })
  assert.equal(resolvedPrBase.missingRequiredBase, false)
  assert.equal(resolvedPrBase.base, forkSha, 'pull_request must resolve merge-base(HEAD, eventBase)')
  const divergedPr = f.run([], {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: prEventFile,
  })
  assert.equal(divergedPr.status, 0, divergedPr.stderr)

  // 6. On a pull_request event with unresolvable base SHA, policy fails closed and respects injected env (not global process.env).
  const badEventFile = join(f.root, '.git', 'bad-pr-event.json')
  writeFileSync(badEventFile, JSON.stringify({ pull_request: { base: { sha: 'deadbeef'.repeat(5) } } }))
  f.git('update-ref', '-d', 'refs/remotes/origin/main')
  const failClosed = f.run([], {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: badEventFile,
  })
  assert.equal(failClosed.status, 1)
  assert.match(failClosed.stderr, /cannot resolve trusted base commit for pull_request event/)
  const baseInfo = resolveRatchetBase(f.root, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: badEventFile })
  assert.equal(baseInfo.missingRequiredBase, true)

  // Injected env event path is honored directly without reading global process.env.
  const injectedFallback = resolveRatchetBase(f.root, { GITHUB_EVENT_PATH: prEventFile })
  assert.equal(injectedFallback.missingRequiredBase, false)
  assert.equal(injectedFallback.base, forkSha)
})

test('Invariant 4 (boundaryFallbacks shrink-only ratchet) blocks comment-padding gaming and passes on removal; totalProductionLines delta is accurately computed and reported', t => {
  const f = createGitFixture(t)
  f.write(
    'lib/adapter.ts',
    [
      'export async function readAdapter(p: Promise<unknown>) {',
      '  // boundary-fallback: optional external adapter cache miss returns null',
      '  const a = await p.catch(() => null)',
      '  // boundary-fallback: optional secondary stream cleanup ignores abort',
      '  await p.catch(() => {})',
      '  return a',
      '}',
      '',
    ].join('\n'),
  )
  f.write('lib/legacy-silent.ts', 'export function legacy() {\n  try { return 1 } catch {}\n}\n')
  f.write('lib/clean.ts', 'export const literal = "// boundary-fallback: string literal is not a comment"\n')

  const wrote = f.run(['--write-baseline'])
  assert.equal(wrote.status, 0, wrote.stderr)
  assert.match(wrote.stdout, /2 boundary-fallbacks across 1 files/)
  assert.match(wrote.stdout, /11 total LOC/)

  const baseBaseline = JSON.parse(readFileSync(join(f.root, BASELINE_PATH), 'utf8'))
  assert.deepEqual(baseBaseline.summary, { filesScanned: 3, totalProductionLines: 11 })
  assert.deepEqual(baseBaseline.boundaryFallbacks, { 'lib/adapter.ts': 2 })
  assert.deepEqual(baseBaseline.silentCatches, { 'lib/legacy-silent.ts': 1 })

  f.commit('base with boundaryFallbacks and summary')
  f.git('branch', '-M', 'main')
  f.git('update-ref', 'refs/remotes/origin/main', 'main')

  // (i) Adding a new // boundary-fallback: comment without baseline update FAILS immediately.
  f.write(
    'lib/clean.ts',
    [
      'export const literal = "// boundary-fallback: string literal is not a comment"',
      'export async function sneak(p: Promise<unknown>) {',
      '  // boundary-fallback: speculative catch padded onto new helper',
      '  return p.catch(() => null)',
      '}',
      '',
    ].join('\n'),
  )
  const paddedNoUpdate = f.run(['--base', 'origin/main'])
  assert.equal(paddedNoUpdate.status, 1)
  assert.match(paddedNoUpdate.stderr, /lib\/clean\.ts: 1 `\/\/ boundary-fallback:` annotation\(s\) \(L3\) not in shrink-only baseline/)
  assert.match(paddedNoUpdate.stderr, /15 LOC \(delta \+4\)/)

  // Attempting to game the gate via --write-baseline still FAILS git monotonicity!
  f.run(['--write-baseline'])
  const paddedWithUpdate = f.run(['--base', 'origin/main'])
  assert.equal(paddedWithUpdate.status, 1)
  assert.match(paddedWithUpdate.stderr, /cannot add lib\/clean\.ts to boundaryFallbacks; anti-bloat baseline is shrink-only/)

  // Slapping // boundary-fallback: onto a baselined silentCatch to game silentCatches down ALSO fails!
  f.git('checkout', '--', 'lib/clean.ts', BASELINE_PATH)
  f.write(
    'lib/legacy-silent.ts',
    'export function legacy() {\n  // boundary-fallback: attempting to game silentCatches down\n  try { return 1 } catch {}\n}\n',
  )
  const gamedSilent = f.run(['--base', 'origin/main'])
  assert.equal(gamedSilent.status, 1)
  assert.match(gamedSilent.stderr, /lib\/legacy-silent\.ts: 1 `\/\/ boundary-fallback:` annotation\(s\) \(L2\) not in shrink-only baseline/)

  // Increasing count in an already-baselined file also FAILS.
  f.git('checkout', '--', 'lib/legacy-silent.ts', BASELINE_PATH)
  f.write(
    'lib/adapter.ts',
    [
      'export async function readAdapter(p: Promise<unknown>) {',
      '  // boundary-fallback: optional external adapter cache miss returns null',
      '  const a = await p.catch(() => null)',
      '  // boundary-fallback: optional secondary stream cleanup ignores abort',
      '  await p.catch(() => {})',
      '  // boundary-fallback: third speculative fallback added later',
      '  await p.catch(() => undefined)',
      '  return a',
      '}',
      '',
    ].join('\n'),
  )
  const increasedFallback = f.run(['--base', 'origin/main'])
  assert.equal(increasedFallback.status, 1)
  assert.match(increasedFallback.stderr, /lib\/adapter\.ts: 3 `\/\/ boundary-fallback:` annotations .* exceed shrink-only baseline \(2\)/)

  // (ii) Removing an existing // boundary-fallback: annotation passes default CI without touching the shared
  //      baseline, fails --strict-ratchet until ratcheted, and passes both after --write-baseline!
  f.write(
    'lib/adapter.ts',
    [
      'export async function readAdapter(p: Promise<unknown>) {',
      '  // boundary-fallback: optional external adapter cache miss returns null',
      '  return p.catch(() => null)',
      '}',
      '',
    ].join('\n'),
  )
  const unratchetedRemoved = f.run(['--base', 'origin/main'])
  assert.equal(unratchetedRemoved.status, 0, unratchetedRemoved.stderr)
  assert.match(unratchetedRemoved.stdout, /8 LOC \(delta -3\)/)
  assert.match(unratchetedRemoved.stdout, /1 ratchetable via --write-baseline/)
  const staleRemoved = f.run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(staleRemoved.status, 1)
  assert.match(staleRemoved.stderr, /stale boundaryFallbacks entry lib\/adapter\.ts shrunk from 2 to 1/)

  f.run(['--write-baseline'])
  const removedPass = f.run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(removedPass.status, 0, removedPass.stderr)
  // (iii) totalProductionLines delta accurately reports net subtraction (-3 LOC) in BOTH CLI and --json!
  assert.match(removedPass.stdout, /8 LOC \(delta -3\)/)
  assert.match(removedPass.stdout, /1 boundary-fallbacks across 1 files/)

  const jsonRun = f.run(['--json', '--base', 'origin/main'])
  assert.equal(jsonRun.status, 0, jsonRun.stderr)
  const payload = JSON.parse(jsonRun.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.totalProductionLines, 8)
  assert.equal(payload.baselineTotalProductionLines, 11)
  assert.equal(payload.totalProductionLinesDelta, -3)
  assert.equal(payload.summary.totalProductionLines, 8)
  assert.equal(payload.summary.baselineTotalProductionLines, 11)
  assert.equal(payload.summary.totalProductionLinesDelta, -3)
  assert.equal(payload.summary.boundaryFallbacks, 1)
  assert.equal(payload.summary.boundaryFallbackFiles, 1)

  // Verify removing the last // boundary-fallback: removes the file from baseline and PASSES.
  f.write('lib/adapter.ts', 'export async function readAdapter(p: Promise<unknown>) {\n  return p\n}\n')
  f.run(['--write-baseline'])
  const allRemoved = f.run(['--base', 'origin/main'])
  assert.equal(allRemoved.status, 0, allRemoved.stderr)
  const finalBaseline = JSON.parse(readFileSync(join(f.root, BASELINE_PATH), 'utf8'))
  assert.deepEqual(finalBaseline.boundaryFallbacks, {})
  assert.equal(finalBaseline.summary.totalProductionLines, 7)

  // Verify legacy baseline (missing boundaryFallbacks & summary) is handled gracefully and bootstraps cleanly.
  f.write('lib/adapter.ts', 'export async function readAdapter(p: Promise<unknown>) {\n  // boundary-fallback: legacy pre-ratchet annotation\n  return p.catch(() => null)\n}\n')
  const legacyBaseline = {
    version: 1,
    thresholds: { ...DEFAULT_THRESHOLDS },
    fileLines: {},
    functionLines: {},
    functionNesting: {},
    silentCatches: { 'lib/legacy-silent.ts': 1 },
  }
  f.write(BASELINE_PATH, `${JSON.stringify(legacyBaseline, null, 2)}\n`)
  f.commit('legacy baseline without boundaryFallbacks or summary')
  f.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  assert.equal(f.run(['--base', 'origin/main']).status, 0)

  // Bootstrapping from legacy baseline via --write-baseline populates boundaryFallbacks & summary cleanly!
  f.run(['--write-baseline'])
  const bootstrapped = f.run(['--base', 'origin/main'])
  assert.equal(bootstrapped.status, 0, bootstrapped.stderr)
  const bootedJson = JSON.parse(readFileSync(join(f.root, BASELINE_PATH), 'utf8'))
  assert.deepEqual(bootedJson.boundaryFallbacks, { 'lib/adapter.ts': 1 })
  assert.equal(bootedJson.summary.totalProductionLines, 8)

  // Once adopted on origin/main, attempting to strip boundaryFallbacks or summary from baseline FAILS!
  f.commit('adopt boundaryFallbacks')
  f.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  f.write(BASELINE_PATH, `${JSON.stringify(legacyBaseline, null, 2)}\n`)
  const stripped = f.run(['--base', 'origin/main'])
  assert.equal(stripped.status, 1)
  assert.match(stripped.stderr, /cannot remove boundaryFallbacks section/)
  assert.match(stripped.stderr, /cannot remove summary section/)

  // Forging summary.totalProductionLines or summary.filesScanned FAILS exact scan parity!
  const forgedLoc = {
    ...bootedJson,
    summary: { filesScanned: bootedJson.summary.filesScanned, totalProductionLines: bootedJson.summary.totalProductionLines + 500 },
  }
  f.write(BASELINE_PATH, `${JSON.stringify(forgedLoc, null, 2)}\n`)
  const forgedLocRun = f.run(['--base', 'origin/main'])
  assert.equal(forgedLocRun.status, 1)
  assert.match(forgedLocRun.stderr, /summary\.totalProductionLines .* does not match actual scan/)

  const forgedFiles = {
    ...bootedJson,
    summary: { filesScanned: bootedJson.summary.filesScanned + 10, totalProductionLines: bootedJson.summary.totalProductionLines },
  }
  f.write(BASELINE_PATH, `${JSON.stringify(forgedFiles, null, 2)}\n`)
  const forgedFilesRun = f.run(['--base', 'origin/main'])
  assert.equal(forgedFilesRun.status, 1)
  assert.match(forgedFilesRun.stderr, /summary\.filesScanned .* does not match actual scan/)
})

test('Invariant 5 (discardedAllSettled): blocks silent rejection swallowing via discarded Promise.allSettled(...) while allowing inspected/returned settlements', t => {
  const bad = inspectAntiBloatSource(
    'lib/discarded-settled.ts',
    `
    export async function swallow(tasks: Promise<unknown>[], flag: boolean) {
      await Promise.allSettled(tasks)
      void Promise.allSettled(tasks)
      Promise.allSettled(tasks)
      if (flag) await Promise.allSettled([tasks[0]])
      const fn = () => void Promise.allSettled(tasks)
      return fn
    }
    `,
  )
  assert.equal(bad.discardedAllSettled.length, 5, `expected 5 discarded Promise.allSettled, got ${bad.discardedAllSettled.length}`)

  const good = inspectAntiBloatSource(
    'lib/inspected-settled.ts',
    `
    export async function handle(tasks: Promise<unknown>[]) {
      const results = await Promise.allSettled(tasks)
      const pending = Promise.allSettled(tasks)
      const tail = () => Promise.allSettled(tasks)
      // boundary-fallback: external teardown hook explicitly documented
      await Promise.allSettled(tasks)
      return { results, pending, tail }
    }
    `,
  )
  assert.deepEqual(good.discardedAllSettled, [])

  const f = createGitFixture(t)
  f.write('lib/teardown.ts', 'export async function teardown(ps: Promise<unknown>[]) {\n  await Promise.allSettled(ps)\n}\n')
  f.write('lib/clean.ts', 'export const ok = 1\n')
  const wrote = f.run(['--write-baseline'])
  assert.equal(wrote.status, 0, wrote.stderr)
  assert.match(wrote.stdout, /1 discarded allSettled across 1 files/)
  const baseJson = JSON.parse(readFileSync(join(f.root, BASELINE_PATH), 'utf8'))
  assert.deepEqual(baseJson.discardedAllSettled, { 'lib/teardown.ts': 1 })
  f.commit('base with discardedAllSettled')
  f.git('branch', '-M', 'main')
  f.git('update-ref', 'refs/remotes/origin/main', 'main')

  // Adding a new discarded Promise.allSettled(...) in a clean file fails immediately!
  f.write('lib/clean.ts', 'export async function sneak(p: Promise<unknown>) {\n  await Promise.allSettled([p])\n}\n')
  const sneaked = f.run(['--base', 'origin/main'])
  assert.equal(sneaked.status, 1)
  assert.match(sneaked.stderr, /lib\/clean\.ts:2 discarded Promise\.allSettled/)

  // Bumping baseline via --write-baseline still fails git monotonicity!
  f.run(['--write-baseline'])
  const bumped = f.run(['--base', 'origin/main'])
  assert.equal(bumped.status, 1)
  assert.match(bumped.stderr, /cannot add lib\/clean\.ts to discardedAllSettled; anti-bloat baseline is shrink-only/)

  // Removing discarded Promise.allSettled in teardown.ts passes default CI without touching the shared
  // baseline, fails --strict-ratchet until ratcheted, and passes both after --write-baseline!
  f.git('checkout', '--', 'lib/clean.ts', BASELINE_PATH)
  f.write('lib/teardown.ts', 'export async function teardown(ps: Promise<unknown>[]) {\n  const settled = await Promise.allSettled(ps)\n  return settled\n}\n')
  const unratcheted = f.run(['--base', 'origin/main'])
  assert.equal(unratcheted.status, 0, unratcheted.stderr)
  assert.match(unratcheted.stdout, /1 ratchetable via --write-baseline/)
  const stale = f.run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /stale discardedAllSettled entry lib\/teardown\.ts shrunk from 1 to 0/)
  f.run(['--write-baseline'])
  const pass = f.run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(pass.status, 0, pass.stderr)
})

test('auditAntiBloat and summarizeSubsystemHeatmap report subsystem totals accurately', () => {
  const scan = {
    thresholds: DEFAULT_THRESHOLDS,
    filesScanned: 2,
    totalProductionLines: 700,
    durationMs: 1,
    results: [
      {
        file: 'lib/cloud-computer/a.ts',
        lineCount: 600,
        exceedsFileCap: true,
        longFunctions: [{ file: 'lib/cloud-computer/a.ts', name: 'fnA', key: 'lib/cloud-computer/a.ts::fnA', line: 10, lineCount: 150 }],
        deepFunctions: [{ file: 'lib/cloud-computer/a.ts', name: 'fnA', key: 'lib/cloud-computer/a.ts::fnA', line: 10, maxDepth: 6 }],
        silentCatches: [{ file: 'lib/cloud-computer/a.ts', line: 20, kind: 'try-empty-catch', invalidReason: false }],
        boundaryFallbacks: [{ file: 'lib/cloud-computer/a.ts', line: 35, reason: 'external timeout', valid: true }],
      },
      {
        file: 'app/api/v1/x/route.ts',
        lineCount: 100,
        exceedsFileCap: false,
        longFunctions: [],
        deepFunctions: [],
        silentCatches: [
          { file: 'app/api/v1/x/route.ts', line: 15, kind: 'promise-return-fallback', invalidReason: false },
          { file: 'app/api/v1/x/route.ts', line: 30, kind: 'try-return-fallback', invalidReason: false },
        ],
        boundaryFallbacks: [],
      },
    ],
  }
  const baseline = buildBaselineFromScan(scan)
  assert.deepEqual(baseline.summary, { filesScanned: 2, totalProductionLines: 700 })
  assert.deepEqual(baseline.boundaryFallbacks, { 'lib/cloud-computer/a.ts': 1 })
  assert.deepEqual(auditAntiBloat(scan, baseline, baseline), [])

  const heatmap = summarizeSubsystemHeatmap(baseline)
  assert.equal(heatmap[0].subsystem, 'lib/cloud-computer/')
  assert.equal(heatmap[0].monolithFiles, 1)
  assert.equal(heatmap[0].maxFileLines, 600)
  assert.equal(heatmap[0].longFunctions, 1)
  assert.equal(heatmap[0].deepFunctions, 1)
  assert.equal(heatmap[0].silentCatches, 1)
  assert.equal(heatmap[0].boundaryFallbacks, 1)
  assert.equal(heatmap[1].subsystem, 'app/api/v1/')
  assert.equal(heatmap[1].silentCatches, 2)
  assert.equal(heatmap[1].boundaryFallbacks, 0)
})

test('live Mikka repository passes anti-bloat AST ratchet policy and is wired into package.json and source-checks CI', () => {
  const { scan, baseline, totalProductionLines, problems } = runAntiBloatPolicy(REPO_ROOT)
  assert.deepEqual(problems, [])
  assert.ok(scan && scan.filesScanned > 1000, `expected > 1000 production files, got ${scan?.filesScanned}`)
  assert.ok(totalProductionLines > 100_000, `expected > 100k production LOC, got ${totalProductionLines}`)
  assert.ok(baseline && Object.keys(baseline.fileLines).length > 0)

  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(
    pkg.scripts['check:anti-bloat'],
    'node scripts/anti-bloat-policy.mjs && node --test scripts/anti-bloat-policy.test.mjs',
  )
  assert.ok(pkg.scripts.check.split(' && ').includes('pnpm check:anti-bloat'))

  const workflow = readFileSync(resolve(REPO_ROOT, '.github/workflows/ui-policy.yml'), 'utf8')
  const sourceChecks = workflow.slice(workflow.indexOf('\n  source-checks:'), workflow.indexOf('\n  daemon-checks:'))
  assert.match(sourceChecks, /fetch-depth:\s*0/)
  assert.match(sourceChecks, /run: pnpm check:anti-bloat/)
})
