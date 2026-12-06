import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import yaml from 'js-yaml'

const config = yaml.load(readFileSync(new URL('../../.mergify.yml', import.meta.url), 'utf8'))
const machineCheck = /^check-success = @github-actions\/\S.*$/
const queueEligibility = new Set(['base = main', '-draft'])

function assertConditions(conditions, path, allowed = new Set()) {
  assert.ok(Array.isArray(conditions) && conditions.length, `${path} must contain conditions`)
  for (const condition of conditions) {
    if (typeof condition === 'string') {
      assert.ok(allowed.has(condition) || machineCheck.test(condition), `${path} has a non-machine condition: ${condition}`)
      continue
    }
    assert.ok(condition && typeof condition === 'object', `${path} has an invalid condition`)
    const [operator, ...extra] = Object.keys(condition)
    assert.ok((operator === 'and' || operator === 'or') && !extra.length, `${path} has an unknown condition group`)
    assertConditions(condition[operator], path, allowed)
  }
}

function assertOwnerCanQueue(candidate) {
  for (const rule of candidate.queue_rules) {
    assertConditions(rule.queue_conditions, 'queue eligibility', queueEligibility)
    assertConditions(rule.merge_conditions, 'queued merges')
  }
  for (const rule of candidate.merge_protections ?? []) {
    assertConditions(rule.if, 'merge protection scope', queueEligibility)
    assertConditions(rule.success_conditions, 'merge protection')
  }
  assert.deepEqual(candidate.merge_protections_settings?.auto_merge_conditions, ['label = queue'],
    'the queue label is the only auto-merge condition')
  assert.deepEqual(candidate.commands_restrictions?.queue?.conditions, [{
    or: ['sender-permission >= write', { and: ['sender = devin-ai-integration[bot]', 'author = devin-ai-integration[bot]'] }],
  }], 'the Devin bot may queue only its own pull requests without weakening merge conditions')
  assert.equal(candidate.pull_request_rules, undefined, 'use the Mergify queue for automatic merges')
}

test('the Public owner can queue a green PR without a second account', () => {
  assertOwnerCanQueue(config)
})

test('Public can add and reorder machine checks', () => {
  const updated = structuredClone(config)
  updated.queue_rules[0].merge_conditions.reverse()
  updated.queue_rules[0].merge_conditions.push('check-success = @github-actions/Additional CI')
  assertOwnerCanQueue(updated)
})

test('adding a required review to a Public merge or protection fails the contract', () => {
  const queue = structuredClone(config)
  queue.queue_rules[0].merge_conditions.push('#approved-reviews-by >= 1')
  assert.throws(() => assertOwnerCanQueue(queue), /queued merges/)

  const protection = structuredClone(config)
  protection.merge_protections = [{
    name: 'Second maintainer approval',
    if: ['base = main'],
    success_conditions: ['approved-reviews-by = second-maintainer'],
  }]
  assert.throws(() => assertOwnerCanQueue(protection), /merge protection/)

  const autoMerge = structuredClone(config)
  autoMerge.merge_protections_settings.auto_merge_conditions.push('label = second-maintainer-approved')
  assert.throws(() => assertOwnerCanQueue(autoMerge), /queue label/)
})
