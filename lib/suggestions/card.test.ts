import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SUGGESTION_ACTIONS, SUGGESTION_SOURCES } from '@/lib/db/schema'
import { chatItems } from '@/lib/coordinator/context'
import { sourcedEventMessage } from '../coordinator/message-safety'
import { CARD_ACTIONS, CARD_LIMITS, CARD_SOURCES, suggestionMessage, type SuggestionCard } from './card'

const at = new Date('2026-10-28T00:00:00Z')
const card: SuggestionCard = { source: 'gmail', action: 'reply', title: 'Re: 周四的会 <urgent> & "now"', actionTitle: '回复 Kevin 的 Gmail 邮件：周四的会改到周三', actor: 'Kevin', url: 'https://mail.example/1' }

test('the card lists match the schema', () => {
  assert.deepEqual([...CARD_SOURCES], [...SUGGESTION_SOURCES])
  assert.deepEqual([...CARD_ACTIONS], [...SUGGESTION_ACTIONS])
})

test('the selected action carries source data separately and normalizes links and titles', () => {
  const { text, suggestion } = suggestionMessage(card)
  assert.deepEqual(suggestion,card)
  assert.ok(!text.includes(card.title))
  const long = { ...card, title: 'a\n「b」' + 'x'.repeat(400), actor: 'K\r\nim', url: 'javascript:alert(1)' }
  const parsed = suggestionMessage(long).suggestion
  assert.equal(parsed.title.length, CARD_LIMITS.title)
  assert.ok(parsed.title.startsWith('a 「b」x'))
  assert.equal(parsed.actor,'K im')
  assert.equal(parsed.url, null)
})

test('pasting a card stays plain text and only the claimed suggestion renders a card', () => {
  const payload = suggestionMessage(card)
  const pasted = '<suggestion source="gmail" action="reply" title="「title」">「reply」</suggestion>'
  const items = [payload, {text:pasted}].map((body,index) => ({
    position:index+1, createdAt:at,
    message:sourcedEventMessage({kind:'user_message',issueId:null,runId:null,payload:body},body.text),
  }))
  assert.deepEqual(chatItems(items).map(item => [item.text, item.suggestion]), [['',card],[pasted,undefined]])
})

test('a GitHub card stored with raw markup is sent as readable words, never the markup or a bot\'s metadata', () => {
  // Made-up hidden metadata in the shape a deploy bot leaves, as an older row stored it (one line).
  const metadata = `[pv]: #${'QUJDREVGR0hJSktMTU5PUA'.repeat(6)}=:${'eyJmYWtlIjp0cnVlfQ'.repeat(6)}`
  const raw: SuggestionCard = { source: 'github', action: 'reply', title: metadata, actionTitle: null, actor: 'deploy-preview[bot]', url: 'https://github.com/a/b/pull/1#issuecomment-2' }
  const { suggestion } = suggestionMessage(raw)
  assert.ok(!JSON.stringify(suggestion).includes('QUJDREVG'))
  assert.equal(suggestion?.title, 'https://github.com/a/b/pull/1#issuecomment-2')
  assert.equal(suggestion?.url, raw.url)

  const heading: SuggestionCard = { ...raw, title: '#### ⚠️ Scanner found **1** secret <!-- state -->', actionTitle: '修复 PR #345 中泄露的密钥', url: null }
  assert.equal(suggestionMessage(heading).suggestion.title, '⚠️ Scanner found 1 secret')
  // A metadata-only card with no link is named by its app.
  assert.equal(suggestionMessage({ ...raw, url: null }).suggestion.title, 'GitHub')
})
