import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { USER_ERROR_CODES } from '@mikka/protocol/user-error-codes'

test('both run error catalogues cover every registered code and detail without displaying raw codes', () => {
  for (const locale of ['zh-CN', 'en']) {
    const { RunErrors } = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'))
    for (const [code, details] of Object.entries(USER_ERROR_CODES)) {
      for (const detail of ['default', ...details]) {
        assert.equal(typeof RunErrors[code]?.[detail], 'string', `${locale} ${code}.${detail}`)
      }
    }
    const local = RunErrors.subscription_local_runtime_unavailable
    assert.notEqual(local.lease_refused, local.model_mismatch)
    assert.doesNotMatch(local.lease_refused, /_unavailable|lease_refused/)
  }
})
