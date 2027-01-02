import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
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

test('runtime debt is measured from Git and stays shrink-only without any baseline file', t => {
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
  assert.match(f.run(['--write-baseline']).stderr, /--write-baseline is retired/)
  assert.equal(f.run(['--write-baseline']).status, 1)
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
  f.commit('before batch')
  rmSync(join(f.root, 'lib/old.ts'))
  f.commit('merge reduction without baseline churn')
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

test('lib/ and app/ enforce strict zero directly (no baseline file), reject re-created baseline, and fail closed on shallow PR base', t => {
  const f = createGitFixture(t)
  f.write('lib/clean.ts', 'export const clean = 1\n')
  f.write('app/page.tsx', 'export const page = 1\n')
  f.write('lib/ignored.test.ts', `${makeLines(500)}export function testHelper() { try { return 1 } catch {} }\n`)
  f.write('lib/generated/gen.ts', `${makeLines(500)}\n`)
  f.commit('clean base')
  f.git('branch', '-M', 'main')
  f.git('update-ref', 'refs/remotes/origin/main', 'main')
  const forkSha = f.git('rev-parse', 'main').trim()

  assert.deepEqual(productionSourceFiles(f.root), ['app/page.tsx', 'lib/clean.ts'])
  const directScan = scanAntiBloatRepository(f.root)
  assert.equal(directScan.filesScanned, 2)
  assert.equal(directScan.totalProductionLines, 2)
  assert.equal(f.run().status, 0)

  // 1. Any violation in lib/ or app/ fails directly across all 6 dimensions.
  f.write('lib/monolith.ts', `${makeLines(451)}${makeNestedFunction('deepNew', 6)}`)
  f.write('lib/long.ts', makeFunctionOfLines('tooLong', 121))
  f.write('lib/silent.ts', 'export function bad() {\n  try { return 1 } catch {}\n}\n')
  f.write(
    'lib/padded.ts',
    'export async function pad(p: Promise<unknown>) {\n  // boundary-fallback: speculative catch padded onto helper\n  return p.catch(() => null)\n}\n',
  )
  f.write('lib/settled.ts', 'export async function drop(ps: Promise<unknown>[]) {\n  await Promise.allSettled(ps)\n}\n')
  const bad = f.run()
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /lib\/monolith\.ts: .* exceeds maxFileLines \(450\)/)
  assert.match(bad.stderr, /function `deepNew` has nesting depth 6 \(cap 5\)/)
  assert.match(bad.stderr, /function `tooLong` is 121 lines \(cap 120\)/)
  assert.match(bad.stderr, /lib\/silent\.ts:2 empty catch \{\}/)
  assert.match(bad.stderr, /lib\/padded\.ts: 1 `\/\/ boundary-fallback:` annotation\(s\) \(L2\) disallowed/)
  assert.match(bad.stderr, /lib\/settled\.ts:2 discarded Promise\.allSettled/)
  for (const p of ['lib/monolith.ts', 'lib/long.ts', 'lib/silent.ts', 'lib/padded.ts', 'lib/settled.ts']) {
    rmSync(join(f.root, p))
  }

  // 2. Re-creating scripts/anti-bloat-baseline.json fails closed immediately.
  f.write('scripts/anti-bloat-baseline.json', '{"version":1}\n')
  const recreated = f.run()
  assert.equal(recreated.status, 1)
  assert.match(recreated.stderr, /scripts\/anti-bloat-baseline\.json: retired zero baseline must not be re-created/)
  rmSync(join(f.root, 'scripts/anti-bloat-baseline.json'))

  // 3. Diverged branch resolves merge-base(HEAD, eventBase) cleanly.
  f.write('lib/main-update.ts', 'export const m = 2\n')
  f.commit('main advances')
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

  // 4. On a pull_request event with unresolvable base SHA, policy fails closed and respects injected env.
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

  const injectedFallback = resolveRatchetBase(f.root, { GITHUB_EVENT_PATH: prEventFile })
  assert.equal(injectedFallback.missingRequiredBase, false)
  assert.equal(injectedFallback.base, forkSha)
})

test('Invariant 5 (discardedAllSettled): blocks silent rejection swallowing via discarded Promise.allSettled(...) while allowing inspected/returned settlements', () => {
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
})

test('auditAntiBloat flags every strict-zero violation and summarizeSubsystemHeatmap reports subsystem totals accurately', () => {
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
        discardedAllSettled: [],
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
        discardedAllSettled: [],
      },
    ],
  }
  const snapshot = buildBaselineFromScan(scan)
  assert.deepEqual(snapshot.summary, { filesScanned: 2, totalProductionLines: 700 })
  assert.deepEqual(snapshot.boundaryFallbacks, { 'lib/cloud-computer/a.ts': 1 })
  assert.equal(auditAntiBloat(scan).length, 7)

  const heatmap = summarizeSubsystemHeatmap(snapshot)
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

test('live Mikka repository enforces strict zero on lib/app without anti-bloat-baseline.json and is wired into package.json and source-checks CI', () => {
  assert.equal(existsSync(resolve(REPO_ROOT, 'scripts/anti-bloat-baseline.json')), false)
  const { scan, totalProductionLines, problems } = runAntiBloatPolicy(REPO_ROOT)
  assert.deepEqual(problems, [])
  assert.ok(scan && scan.filesScanned > 1000, `expected > 1000 production files, got ${scan?.filesScanned}`)
  assert.ok(totalProductionLines > 100_000, `expected > 100k production LOC, got ${totalProductionLines}`)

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
