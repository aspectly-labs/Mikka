import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  escapeXml,
  mergeJunitXml,
  parseTapToSuite,
  renderJunitXml,
  tapToJunitXml,
} from './mergify-junit.mjs'

const cliPath = new URL('./mergify-junit.mjs', import.meta.url).pathname

test('escapeXml strips illegal XML 1.0 control chars and escapes reserved entities', () => {
  assert.equal(
    escapeXml('a & b <c> "d" \'e\'\u0000\u0007\u001b\n\t'),
    'a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;\n\t',
  )
})

test('parseTapToSuite parses passing, failing, skipped, todo and nested subtests with durations and YAML diagnostics', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: parent suite',
    '    # Subtest: passes cleanly',
    '    ok 1 - passes cleanly',
    '      ---',
    '      duration_ms: 12.5',
    '      ...',
    '    # Subtest: fails with assertion',
    '    not ok 2 - fails with assertion',
    '      ---',
    '      duration_ms: 45.25',
    '      failureType: \'testCodeFailure\'',
    '      error: \'Expected 1 to equal 2 & <strict>\'',
    '      code: \'ERR_ASSERTION\'',
    '      stack: |-',
    '        AssertionError: Expected 1 to equal 2',
    '            at file:///repo/example.test.mjs:10:5',
    '      ...',
    '    ok 3 - skipped case # SKIP not applicable on linux',
    '      ---',
    '      duration_ms: 0.1',
    '      ...',
    '    ok 4 - planned case # TODO follow-up',
    '    1..4',
    'not ok 1 - parent suite',
    '  ---',
    '  duration_ms: 60',
    '  type: \'suite\'',
    '  ...',
    '1..1',
  ].join('\n')

  const suite = parseTapToSuite(tap, {
    suiteName: 'core-units-shard-1',
    classname: 'scripts/example.test.mjs',
    file: 'scripts/example.test.mjs',
  })

  assert.equal(suite.name, 'core-units-shard-1')
  assert.equal(suite.tests, 4)
  assert.equal(suite.failures, 1)
  assert.equal(suite.errors, 0)
  assert.equal(suite.skipped, 2)
  assert.ok(Math.abs(suite.timeSeconds - 0.05785) < 1e-6)

  assert.equal(suite.testcases[0].name, 'parent suite > passes cleanly')
  assert.equal(suite.testcases[0].status, 'passed')
  assert.equal(suite.testcases[1].name, 'parent suite > fails with assertion')
  assert.equal(suite.testcases[1].status, 'failed')
  assert.equal(suite.testcases[1].failure.type, 'ERR_ASSERTION')
  assert.equal(suite.testcases[1].failure.message, 'Expected 1 to equal 2 & <strict>')
  assert.match(suite.testcases[1].failure.body, /example\.test\.mjs:10:5/)
  assert.equal(suite.testcases[2].status, 'skipped')
  assert.equal(suite.testcases[2].skipReason, 'not applicable on linux')
  assert.equal(suite.testcases[3].status, 'skipped')
  assert.equal(suite.testcases[3].skipReason, 'follow-up')

  const xml = renderJunitXml([suite], { name: 'Core unit checks' })
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/)
  assert.match(xml, /<testsuites name="Core unit checks" tests="4" failures="1" errors="0" skipped="2"/)
  assert.match(xml, /file="scripts\/example\.test\.mjs"/)
  assert.match(xml, /message="Expected 1 to equal 2 &amp; &lt;strict&gt;"/)
  assert.match(xml, /<skipped message="not applicable on linux"\/>/)
})

test('mergeJunitXml aggregates multiple shards and Node built-in junit output accurately', () => {
  const shardB = tapToJunitXml(
    'TAP version 13\nok 1 - alpha\n  ---\n  duration_ms: 100\n  ...\n1..1\n',
    { suiteName: 'shard-b' },
  )
  const shardA = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<testsuites>',
    '  <testsuite name="shard-a" tests="2" failures="1" errors="0" skipped="0" time="0.250000">',
    '    <testcase name="ok case" classname="db" time="0.100000"/>',
    '    <testcase name="bad case" classname="db" time="0.150000">',
    '      <failure message="boom" type="Error">stack</failure>',
    '    </testcase>',
    '  </testsuite>',
    '</testsuites>',
  ].join('\n')

  const merged = mergeJunitXml([shardB, shardA], { name: 'Database checks', sortSuites: true })
  assert.equal(merged.match(/<\?xml/g)?.length, 1, 'single XML declaration')
  assert.match(merged, /<testsuites name="Database checks" tests="3" failures="1" errors="0" skipped="0" time="0\.350000">/)
  assert.ok(merged.indexOf('name="shard-a"') < merged.indexOf('name="shard-b"'), 'sortSuites orders deterministically')
})

test('fail-closed errors on empty or invalid inputs', () => {
  assert.throws(() => parseTapToSuite(null), /MERGIFY_JUNIT_TAP_INPUT_INVALID/)
  assert.throws(() => mergeJunitXml([]), /MERGIFY_JUNIT_NO_INPUTS/)
  assert.throws(() => mergeJunitXml(['<not-junit/>']), /MERGIFY_JUNIT_EMPTY_OR_INVALID_XML/)
})

test('CLI convert and merge handle real node --test TAP and built-in junit outputs end-to-end', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mikka-mergify-junit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fixtureTest = join(dir, 'sample.test.mjs')
  writeFileSync(
    fixtureTest,
    [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "test('adds numbers', () => { assert.equal(1 + 1, 2) })",
      "test('skipped check', { skip: 'optional' }, () => {})",
    ].join('\n'),
  )

  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT

  const tapOut = execFileSync(process.execPath, ['--test', '--test-reporter=tap', fixtureTest], {
    encoding: 'utf8',
    env: childEnv,
  })
  const tapFile = join(dir, 'shard1.tap')
  const shard1Xml = join(dir, 'shard1.xml')
  writeFileSync(tapFile, tapOut, 'utf8')

  execFileSync(process.execPath, [
    cliPath,
    'convert',
    '--suite',
    'unit-shard-1',
    '--input',
    tapFile,
    '--output',
    shard1Xml,
  ])

  const nativeJunit = execFileSync(process.execPath, ['--test', '--test-reporter=junit', fixtureTest], {
    encoding: 'utf8',
    env: childEnv,
  })
  const shard2Xml = join(dir, 'shard2.xml')
  writeFileSync(shard2Xml, nativeJunit, 'utf8')

  const mergedFile = join(dir, 'out', 'merged.xml')
  execFileSync(process.execPath, [
    cliPath,
    'merge',
    '--name',
    'Core unit checks',
    '--sort',
    '--output',
    mergedFile,
    shard1Xml,
    shard2Xml,
  ])

  const merged = readFileSync(mergedFile, 'utf8')
  assert.match(merged, /<testsuites name="Core unit checks" tests="4" failures="0" errors="0" skipped="2"/)
  assert.match(merged, /name="adds numbers"/)
  assert.match(merged, /<skipped/)
})
