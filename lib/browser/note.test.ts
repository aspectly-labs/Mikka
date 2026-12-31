import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sourcedEventMessage } from '@/lib/coordinator/message-safety'
import { chatItems } from '@/lib/coordinator/context'
import { browserNotesSchema, type BrowserNote } from './note'

const ORIGIN = 'https://mikka.example.com'
const element: BrowserNote = { n: 1, kind: 'element', url: `${ORIGIN}/mikka/memories`, label: '周会 · 删除', note: '删了，刷新又回来了 a < b & "c"', selector: 'body > main > table > tr:nth-of-type(2) > td > button' }
const region: BrowserNote = { n: 2, kind: 'region', url: 'https://example.org/pricing?x=1', label: 'example.org/pricing', note: '这里的价格不对', rect: { x: 10, y: 20, width: 200, height: 80, viewportWidth: 560, viewportHeight: 800 } }

test('browser notes retain geometry and reject invalid addresses, overlong notes and excessive counts', () => {
  assert.deepEqual(browserNotesSchema.parse([element,region]), [element,region])
  for (const invalid of [{n:0}, {url:'file:///test'}, {note:'x'.repeat(501)}]) {
    assert.equal(browserNotesSchema.safeParse([{...element, ...invalid}]).success,false)
  }
  assert.equal(browserNotesSchema.safeParse(Array(21).fill(region)).success,false)
})

test('only the selected quote and notes render above the original text', () => {
  const quote = { artifactId: '0b6f7c1e-3a54-4a4e-9d55-2f1f0d4f7a10', version: 1, kind: 'text' as const, text: '首页' }
  const text = '<browser-note n="1" kind="element" url="https://example.test" label="Ctrl">Pasted text</browser-note>\n再看看'
  const message = sourcedEventMessage({kind:'user_message', issueId:null, runId:null, payload:{text,quote,notes:[element]}}, text)
  const [item] = chatItems([{position:1, message, createdAt:new Date()}])
  assert.equal(item.text, text)
  assert.deepEqual(item.quote, quote)
  assert.deepEqual(item.notes, [element])
})
