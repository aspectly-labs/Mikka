import assert from 'node:assert/strict'
import test from 'node:test'
import { ACCEPTED_BOT_SHAPES, DEFAULT_BOT_COLOR, DEFAULT_BOT_SHAPE, isStoredBotColor } from '../lib/bot-shapes.ts'

test('the API accepts every body and every old id without duplicates, and rejects prototype keys', () => {
  assert.equal(new Set(ACCEPTED_BOT_SHAPES).size, ACCEPTED_BOT_SHAPES.length)
  assert.ok(ACCEPTED_BOT_SHAPES.includes(DEFAULT_BOT_SHAPE))
  assert.ok(ACCEPTED_BOT_SHAPES.includes('cercle'))
  assert.ok(ACCEPTED_BOT_SHAPES.includes('clover'))
  for (const shape of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'heart']) {
    assert.equal(ACCEPTED_BOT_SHAPES.includes(shape), false, shape)
  }
})

test('the API accepts valid preset looks, custom hex looks, and legacy bloub colours', () => {
  assert.equal(isStoredBotColor(DEFAULT_BOT_COLOR), true)
  assert.equal(isStoredBotColor('rouge'), true)
  const full = 'look:c=blue;f=m;h=beanie;g=shades;p;b'
  assert.ok(full.length <= 50)
  assert.equal(isStoredBotColor(full), true)
  const custom = 'look:c=#1a2b3c;f=m;h=beanie;g=shades;p;b'
  assert.ok(custom.length <= 40)
  assert.equal(isStoredBotColor(custom), true)
})

test('the API refuses colours no client writes', () => {
  for (const value of ['look:c=chartreuse', 'look:c=toString', 'look:c=constructor', 'look:c=__proto__', 'look:c=valueOf', 'look:c=hasOwnProperty', 'look:c=#FF0000', 'look:c=#ff00', 'look:h=fez', 'look:b;p', '#ff0000', '', 'look:']) assert.equal(isStoredBotColor(value), false, value)
})
