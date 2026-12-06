import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

const ROOT = process.cwd()

// Sensitive attribute key segments that must never be allowlisted or attached to spans.
// Safe numeric token counters (`*_tokens` like `mikka.ai.input_tokens`) are intentionally not matched.
const FORBIDDEN_ATTRIBUTE_KEY = /(?:^|[._-])(?:prompt|prompts|completion|message_body|request_body|response_body|secret|secrets|password|passwd|authorization|cookie|cookies|api_key|apikey|access_token|refresh_token|auth_token|id_token|bearer|credential|credentials|private_key|raw_token)(?:$|[._-])/i

function extractAllowlistKeys(sanitizeSource) {
  const match = /const\s+ALLOWED\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/.exec(sanitizeSource)
  assert.ok(match, 'lib/tracing/sanitize.ts must define `const ALLOWED = new Set([...])`')
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1])
}

function findForbiddenAllowlistKeys(keys) {
  return keys.filter(key => FORBIDDEN_ATTRIBUTE_KEY.test(key))
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

function findForbiddenSpanAttributeCalls(files) {
  const violations = []
  for (const [filePath, rawSource] of Object.entries(files)) {
    const code = stripComments(rawSource)
    for (const match of code.matchAll(/\.setAttribute\s*\(\s*['"]([^'"]+)['"]/g)) {
      const key = match[1]
      if (FORBIDDEN_ATTRIBUTE_KEY.test(key)) {
        violations.push({ file: filePath, key, api: 'setAttribute' })
      }
    }
    for (const match of code.matchAll(/\.setAttributes\s*\(\s*\{([^}]*)\}/g)) {
      const body = match[1]
      for (const prop of body.matchAll(/(?:['"]([^'"]+)['"]|\b([A-Za-z_][A-Za-z0-9_]*)\b)\s*:/g)) {
        const key = prop[1] ?? prop[2]
        if (key && FORBIDDEN_ATTRIBUTE_KEY.test(key)) {
          violations.push({ file: filePath, key, api: 'setAttributes' })
        }
      }
    }
  }
  return violations
}

function collectRuntimeFiles(directories) {
  const collected = {}
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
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

test('lib/tracing/sanitize.ts enforces fail-closed allowlist with zero sensitive prompt/token/secret/auth keys', () => {
  const source = readFileSync(join(ROOT, 'lib/tracing/sanitize.ts'), 'utf8')
  const keys = extractAllowlistKeys(source)
  assert.ok(keys.length > 20, 'tracing allowlist must remain populated')
  assert.deepEqual(findForbiddenAllowlistKeys(keys), [])
  assert.match(source, /if\s*\(!ALLOWED\.has\(key\)\)\s*continue/)
  assert.match(source, /\bscrubString\(/)
})

test('runtime tracing calls never attach raw prompt, token, secret, or authorization header attributes', () => {
  const runtimeFiles = collectRuntimeFiles(['lib', 'app'])
  assert.deepEqual(findForbiddenSpanAttributeCalls(runtimeFiles), [])
})

test('tracing allowlist guard catches sensitive keys while allowing safe token-count and correlation attributes', () => {
  assert.deepEqual(
    findForbiddenAllowlistKeys([
      'mikka.ai.input_tokens',
      'mikka.thread_id',
      'http.status_code',
      'mikka.ai.prompt',
      'http.request.header.authorization',
      'mikka.auth.access_token',
      'mikka.secret',
    ]).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'http.request.header.authorization',
      'mikka.ai.prompt',
      'mikka.auth.access_token',
      'mikka.secret',
    ],
  )

  const synthetic = {
    'lib/bad.ts': [
      'span.setAttribute("mikka.ai.prompt", userText)',
      'span.setAttributes({ "http.request.header.cookie": rawCookie, "mikka.thread_id": id })',
    ].join('\n'),
    'lib/good.ts': [
      '// Never log authorization or prompt.',
      'span.setAttribute("mikka.ai.input_tokens", 120)',
      'span.setAttributes({ "mikka.thread_id": id, "http.status_code": 200 })',
    ].join('\n'),
  }
  const violations = findForbiddenSpanAttributeCalls(synthetic)
  assert.deepEqual(
    violations.map(v => `${v.file}:${v.api}:${v.key}`).sort((a, b) => a.localeCompare(b, 'en')),
    [
      'lib/bad.ts:setAttribute:mikka.ai.prompt',
      'lib/bad.ts:setAttributes:http.request.header.cookie',
    ],
  )
})
