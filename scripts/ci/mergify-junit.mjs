// Zero-dependency Node test runner (TAP) -> JUnit XML converter and multi-shard
// JUnit XML merger for Mergify CI Insights (Core unit checks & Database checks).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// XML 1.0 disallows most ASCII control characters except TAB (0x09), LF (0x0A), CR (0x0D).
function stripInvalidXmlChars(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const allowed = code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)
    if (allowed) out += text[i]
  }
  return out
}

export function escapeXml(value) {
  return stripInvalidXmlChars(String(value ?? ''))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function unescapeXml(value) {
  return String(value ?? '')
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

function formatSeconds(seconds) {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0
  return safe.toFixed(6)
}

function parseYamlDiagnostics(lines, startIndex, indent) {
  const details = {}
  let index = startIndex
  let currentKey = null
  let blockLines = []

  const flushBlock = () => {
    if (currentKey && blockLines.length > 0) {
      details[currentKey] = blockLines.join('\n').trimEnd()
    }
    currentKey = null
    blockLines = []
  }

  while (index < lines.length) {
    const raw = lines[index]
    const trimmed = raw.trim()
    if (trimmed === '...') {
      flushBlock()
      return { details, nextIndex: index + 1 }
    }
    const lineIndent = raw.length - raw.trimStart().length
    if (currentKey && lineIndent > indent + 2) {
      blockLines.push(raw.slice(Math.min(raw.length, indent + 4)))
      index++
      continue
    }
    flushBlock()
    const match = /^\s*([A-Za-z0-9_.-]+):\s*(.*)$/.exec(raw)
    if (match) {
      const [, key, rawValue] = match
      if (rawValue === '|-' || rawValue === '|') {
        currentKey = key
        blockLines = []
      } else {
        details[key] = rawValue.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1')
      }
    }
    index++
  }
  flushBlock()
  return { details, nextIndex: index }
}

/**
 * Parse Node.js `--test-reporter=tap` output into a structured JUnit suite.
 * Captures leaf test results (including nested subtests), durations, skips/todos,
 * and YAML failure diagnostics.
 */
export function parseTapToSuite(tapText, { suiteName = 'node-test', classname = suiteName, file = '' } = {}) {
  if (typeof tapText !== 'string') {
    throw new TypeError('MERGIFY_JUNIT_TAP_INPUT_INVALID')
  }
  const lines = tapText.replaceAll('\r\n', '\n').split('\n')
  const scopeByIndent = new Map()
  const testcases = []

  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const subtestMatch = /^(\s*)# Subtest:\s+(.+)$/.exec(line)
    if (subtestMatch) {
      const indent = subtestMatch[1].length
      scopeByIndent.set(indent, subtestMatch[2].trim())
      for (const existingIndent of scopeByIndent.keys()) {
        if (existingIndent > indent) scopeByIndent.delete(existingIndent)
      }
      index++
      continue
    }

    const resultMatch = /^(\s*)(not ok|ok)\s+(\d+)(?:\s+-\s+(.*))?$/.exec(line)
    if (!resultMatch) {
      index++
      continue
    }

    const indent = resultMatch[1].length
    const passed = resultMatch[2] === 'ok'
    const number = resultMatch[3]
    let title = (resultMatch[4] ?? `test ${number}`).trim()

    let status = passed ? 'passed' : 'failed'
    let skipReason = ''
    const directiveMatch = /^(.*?)\s+#\s*(SKIP|TODO)(?:\s+(.*))?$/i.exec(title)
    if (directiveMatch) {
      title = (directiveMatch[1] || `test ${number}`).trim()
      const directive = directiveMatch[2].toUpperCase()
      skipReason = (directiveMatch[3] ?? directive).trim()
      status = 'skipped'
    }

    // Check if the next non-empty line is a YAML diagnostic block at this indent.
    let details = {}
    let nextIndex = index + 1
    if (nextIndex < lines.length && lines[nextIndex].trim() === '---') {
      const parsed = parseYamlDiagnostics(lines, nextIndex + 1, indent)
      details = parsed.details
      nextIndex = parsed.nextIndex
    }

    // Drop parent suite summary lines when nested subtests were already recorded under them.
    const isParentSummary = details.type === 'suite'
      || (indent === 0 && testcases.some(tc => tc._parent === title))

    if (!isParentSummary) {
      const ancestors = [...scopeByIndent.entries()]
        .filter(([scopeIndent]) => scopeIndent < indent)
        .sort((a, b) => a[0] - b[0])
        .map(([, name]) => name)
      const fullName = ancestors.length > 0 ? `${ancestors.join(' > ')} > ${title}` : title
      const durationMs = Number.parseFloat(details.duration_ms ?? '0')
      const timeSeconds = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs / 1000 : 0
      const failureMessage = details.error || details.failureType || 'Test failed'
      const failureType = details.code || details.failureType || 'AssertionError'
      const failureStack = details.stack || failureMessage

      testcases.push({
        name: fullName,
        classname,
        file: file || undefined,
        timeSeconds,
        status,
        skipReason,
        failure: status === 'failed'
          ? { message: failureMessage, type: failureType, body: failureStack }
          : null,
        _parent: ancestors[0] ?? null,
      })
    }

    index = nextIndex
  }

  let failures = 0
  let skipped = 0
  let totalSeconds = 0
  const cleanCases = testcases.map(({ _parent, ...tc }) => {
    if (tc.status === 'failed') failures++
    else if (tc.status === 'skipped') skipped++
    totalSeconds += tc.timeSeconds
    return tc
  })

  return {
    name: suiteName,
    tests: cleanCases.length,
    failures,
    errors: 0,
    skipped,
    timeSeconds: totalSeconds,
    testcases: cleanCases,
  }
}

export function renderTestSuiteXml(suite) {
  const attrs = [
    `name="${escapeXml(suite.name)}"`,
    `tests="${suite.tests}"`,
    `failures="${suite.failures}"`,
    `errors="${suite.errors ?? 0}"`,
    `skipped="${suite.skipped}"`,
    `time="${formatSeconds(suite.timeSeconds)}"`,
  ]
  if (suite.testcases.length === 0) {
    return `  <testsuite ${attrs.join(' ')}/>`
  }
  const body = suite.testcases.map(tc => {
    const tcAttrs = [
      `name="${escapeXml(tc.name)}"`,
      `classname="${escapeXml(tc.classname)}"`,
      `time="${formatSeconds(tc.timeSeconds)}"`,
    ]
    if (tc.file) tcAttrs.push(`file="${escapeXml(tc.file)}"`)
    if (tc.status === 'skipped') {
      const msg = tc.skipReason ? ` message="${escapeXml(tc.skipReason)}"` : ''
      return `    <testcase ${tcAttrs.join(' ')}>\n      <skipped${msg}/>\n    </testcase>`
    }
    if (tc.failure) {
      return [
        `    <testcase ${tcAttrs.join(' ')}>`,
        `      <failure message="${escapeXml(tc.failure.message)}" type="${escapeXml(tc.failure.type)}">${escapeXml(tc.failure.body)}</failure>`,
        '    </testcase>',
      ].join('\n')
    }
    return `    <testcase ${tcAttrs.join(' ')}/>`
  })
  return `  <testsuite ${attrs.join(' ')}>\n${body.join('\n')}\n  </testsuite>`
}

export function renderJunitXml(suites, { name = 'mikka-ci' } = {}) {
  const totals = suites.reduce(
    (acc, suite) => ({
      tests: acc.tests + (suite.tests ?? 0),
      failures: acc.failures + (suite.failures ?? 0),
      errors: acc.errors + (suite.errors ?? 0),
      skipped: acc.skipped + (suite.skipped ?? 0),
      timeSeconds: acc.timeSeconds + (suite.timeSeconds ?? 0),
    }),
    { tests: 0, failures: 0, errors: 0, skipped: 0, timeSeconds: 0 },
  )
  const headerAttrs = [
    `name="${escapeXml(name)}"`,
    `tests="${totals.tests}"`,
    `failures="${totals.failures}"`,
    `errors="${totals.errors}"`,
    `skipped="${totals.skipped}"`,
    `time="${formatSeconds(totals.timeSeconds)}"`,
  ]
  const renderedSuites = suites.map(renderTestSuiteXml)
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites ${headerAttrs.join(' ')}>`,
    ...renderedSuites,
    '</testsuites>',
    '',
  ].join('\n')
}

export function tapToJunitXml(tapText, options = {}) {
  const suite = parseTapToSuite(tapText, options)
  return renderJunitXml([suite], { name: options.rootName ?? suite.name })
}

function parseTagAttributes(attrSource) {
  const attrs = {}
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match = pattern.exec(attrSource)
  while (match) {
    attrs[match[1]] = unescapeXml(match[2] ?? match[3] ?? '')
    match = pattern.exec(attrSource)
  }
  return attrs
}

function extractTestSuiteBlocks(xmlText, fallbackSuiteName = 'node-test') {
  const stripped = String(xmlText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .trim()
  const blocks = []
  const suitePattern = /<testsuite\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testsuite>)/gi
  let match = suitePattern.exec(stripped)
  while (match) {
    const rawBlock = match[0].trim()
    const attrs = parseTagAttributes(match[1] ?? '')
    const body = match[2] ?? ''
    const testcaseCount = (body.match(/<testcase\b/gi) ?? []).length
    const failureCount = (body.match(/<failure\b/gi) ?? []).length
    const errorCount = (body.match(/<error\b/gi) ?? []).length
    const skippedCount = (body.match(/<skipped\b/gi) ?? []).length
    const tests = attrs.tests === undefined ? testcaseCount : Number.parseInt(attrs.tests, 10)
    const failures = attrs.failures === undefined ? failureCount : Number.parseInt(attrs.failures, 10)
    const errors = attrs.errors === undefined ? errorCount : Number.parseInt(attrs.errors, 10)
    const skipped = attrs.skipped === undefined ? skippedCount : Number.parseInt(attrs.skipped, 10)
    const timeSeconds = attrs.time === undefined ? 0 : Number.parseFloat(attrs.time)
    blocks.push({
      name: attrs.name ?? '',
      xml: rawBlock,
      tests: Number.isFinite(tests) ? tests : 0,
      failures: Number.isFinite(failures) ? failures : 0,
      errors: Number.isFinite(errors) ? errors : 0,
      skipped: Number.isFinite(skipped) ? skipped : 0,
      timeSeconds: Number.isFinite(timeSeconds) && timeSeconds >= 0 ? timeSeconds : 0,
    })
    match = suitePattern.exec(stripped)
  }
  // Node 24's built-in `--test-reporter=junit` emits direct `<testcase>` children
  // inside `<testsuites>` for top-level tests without a `describe()` suite.
  if (blocks.length === 0) {
    const rootMatch = /<testsuites\b([^>]*)>([\s\S]*?)<\/testsuites>/i.exec(stripped)
    if (rootMatch && /<testcase\b/i.test(rootMatch[2])) {
      const rootAttrs = parseTagAttributes(rootMatch[1] ?? '')
      const body = rootMatch[2].trim()
      const testcaseCount = (body.match(/<testcase\b/gi) ?? []).length
      const failureCount = (body.match(/<failure\b/gi) ?? []).length
      const errorCount = (body.match(/<error\b/gi) ?? []).length
      const skippedCount = (body.match(/<skipped\b/gi) ?? []).length
      let timeSeconds = 0
      const tcTimePattern = /<testcase\b[^>]*\btime\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
      let tcMatch = tcTimePattern.exec(body)
      while (tcMatch) {
        const parsed = Number.parseFloat(tcMatch[1] ?? tcMatch[2] ?? '0')
        if (Number.isFinite(parsed) && parsed >= 0) timeSeconds += parsed
        tcMatch = tcTimePattern.exec(body)
      }
      const suiteName = rootAttrs.name || fallbackSuiteName
      const wrapped = [
        `<testsuite name="${escapeXml(suiteName)}" tests="${testcaseCount}" failures="${failureCount}" errors="${errorCount}" skipped="${skippedCount}" time="${formatSeconds(timeSeconds)}">`,
        ...body.split('\n').map(line => `  ${line.trimStart()}`),
        '</testsuite>',
      ].join('\n')
      blocks.push({
        name: suiteName,
        xml: wrapped,
        tests: testcaseCount,
        failures: failureCount,
        errors: errorCount,
        skipped: skippedCount,
        timeSeconds,
      })
    }
  }
  return blocks
}

/**
 * Merge multiple JUnit XML documents (from Node `--test-reporter=junit` shards or
 * `tapToJunitXml`) into a single Mergify-compatible `<testsuites>` XML document.
 */
export function mergeJunitXml(xmlDocuments, { name = 'mikka-ci', sortSuites = false } = {}) {
  if (!Array.isArray(xmlDocuments) || xmlDocuments.length === 0) {
    throw new Error('MERGIFY_JUNIT_NO_INPUTS')
  }
  const blocks = []
  for (const doc of xmlDocuments) {
    const extracted = extractTestSuiteBlocks(doc)
    if (extracted.length === 0) {
      throw new Error('MERGIFY_JUNIT_EMPTY_OR_INVALID_XML')
    }
    blocks.push(...extracted)
  }
  const ordered = sortSuites
    ? [...blocks].sort((a, b) => a.name.localeCompare(b.name))
    : blocks

  const totals = ordered.reduce(
    (acc, item) => ({
      tests: acc.tests + item.tests,
      failures: acc.failures + item.failures,
      errors: acc.errors + item.errors,
      skipped: acc.skipped + item.skipped,
      timeSeconds: acc.timeSeconds + item.timeSeconds,
    }),
    { tests: 0, failures: 0, errors: 0, skipped: 0, timeSeconds: 0 },
  )
  const headerAttrs = [
    `name="${escapeXml(name)}"`,
    `tests="${totals.tests}"`,
    `failures="${totals.failures}"`,
    `errors="${totals.errors}"`,
    `skipped="${totals.skipped}"`,
    `time="${formatSeconds(totals.timeSeconds)}"`,
  ]
  const indented = ordered.map(item =>
    item.xml
      .split('\n')
      .map(line => `  ${line}`)
      .join('\n'),
  )
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites ${headerAttrs.join(' ')}>`,
    ...indented,
    '</testsuites>',
    '',
  ].join('\n')
}

function readUtf8(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (cause) {
    throw new Error(`MERGIFY_JUNIT_READ_FAILED:${filePath}`, { cause })
  }
}

function writeUtf8(filePath, content) {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content, 'utf8')
  } catch (cause) {
    throw new Error(`MERGIFY_JUNIT_WRITE_FAILED:${filePath}`, { cause })
  }
}

export function runCli(argv) {
  const [command, ...rest] = argv
  const options = {
    suite: 'node-test',
    name: 'mikka-ci',
    classname: '',
    file: '',
    input: '',
    output: '',
    sort: false,
    positionals: [],
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--suite') options.suite = rest[++i] ?? ''
    else if (arg === '--name') options.name = rest[++i] ?? ''
    else if (arg === '--classname') options.classname = rest[++i] ?? ''
    else if (arg === '--file') options.file = rest[++i] ?? ''
    else if (arg === '--input') options.input = rest[++i] ?? ''
    else if (arg === '--output') options.output = rest[++i] ?? ''
    else if (arg === '--sort') options.sort = true
    else if (arg.startsWith('--')) throw new Error(`MERGIFY_JUNIT_UNKNOWN_OPTION:${arg}`)
    else options.positionals.push(arg)
  }

  if (command === 'convert') {
    const tapText = options.input ? readUtf8(options.input) : readFileSync(0, 'utf8')
    const xml = tapToJunitXml(tapText, {
      suiteName: options.suite,
      rootName: options.name === 'mikka-ci' ? options.suite : options.name,
      classname: options.classname || options.suite,
      file: options.file,
    })
    if (options.output) writeUtf8(options.output, xml)
    else process.stdout.write(xml)
    return xml
  }

  if (command === 'merge') {
    const inputs = options.positionals
    if (inputs.length === 0) throw new Error('MERGIFY_JUNIT_NO_INPUTS')
    const docs = inputs.map(filePath => readUtf8(filePath))
    const xml = mergeJunitXml(docs, { name: options.name, sortSuites: options.sort })
    if (options.output) writeUtf8(options.output, xml)
    else process.stdout.write(xml)
    return xml
  }

  throw new Error('MERGIFY_JUNIT_USAGE: convert|merge')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2))
}
