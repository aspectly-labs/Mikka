import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

for (const [file, names] of [
  ['desktop-release.yml', ['APPLE_DEVELOPER_ID_P12_BASE64', 'APPLE_DEVELOPER_ID_P12_PASSWORD', 'APPLE_TEAM_ID', 'ASC_API_KEY_P8', 'ASC_API_KEY_ID', 'ASC_API_ISSUER_ID']],
]) test(file + ' reads the existing canonical platform names through OIDC, without static repository credentials', () => {
  const source = readFileSync(new URL('../.github/workflows/' + file, import.meta.url), 'utf8')
  assert.ok(!source.includes('secrets.'))
  assert.ok(source.includes('id-token: write'))
  assert.ok(source.includes('node scripts/release/apple-credentials.mjs'))
  for (const name of names) {
    const label = '- name: Read existing ' + name + ' through OIDC'
    const start = source.indexOf(label); assert.ok(start >= 0, name)
    const end = source.indexOf('\n      - ', start + label.length)
    const block = source.slice(start, end < 0 ? source.length : end)
    for (const text of ['method: oidc', 'identity-id: 2cf9fa19-b9db-4c08-8ca0-b31859f2cbac', 'secret-path: /platform', 'secret-name: ' + name, 'recursive: false', 'include-imports: false']) assert.ok(block.includes(text), name + ':' + text)
  }
})
