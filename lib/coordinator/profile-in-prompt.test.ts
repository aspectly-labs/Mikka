import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promptWithCachedContext } from './prompt-parts'

const PROFILE = '## What Mikka knows about the person\nMikka learnt these from the person\'s connected apps.\n- tool:\n  - Uses pnpm\n'

test('with no memory and no profile the instructions are unchanged', () => {
  assert.equal(promptWithCachedContext('base', '', '', '').instructions, 'base')
  assert.equal(promptWithCachedContext('base', '', '', '', '').instructions, 'base')
})

test('the person\'s own notes and what Mikka learnt can each stand alone', () => {
  assert.equal(promptWithCachedContext('base', '', '', '', PROFILE).instructions, `base\n\n${PROFILE}`)
  assert.equal(promptWithCachedContext('base', '', '- a note', '', '').instructions, 'base\n\n## What the person asked you to remember\n- a note')
})

test('repository context, personal notes and profile keep their exact order and spacing across turns', () => {
  const github = 'GitHub: the person is @octo.'
  const expected = `RULES\n${github}\n\n## What the person asked you to remember\n- likes tea\n\n${PROFILE}`
  for (const tail of ['\nLIVE', '\nOTHER']) {
    assert.equal(promptWithCachedContext('RULES', github, '- likes tea', tail, PROFILE).instructions, expected + tail)
  }
})
