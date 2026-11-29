import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldRepository, repositoryApplies } from './repository'

test('a repository folds to one form however its remote is spelled', () => {
  for (const spelling of ['https://github.com/Acme/Widget.git', 'git@github.com:acme/widget', 'ssh://git@github.com/acme/widget/', 'Acme/Widget', 'ACME/widget.git']) {
    assert.equal(foldRepository(spelling), 'acme/widget', spelling)
  }
  // A remote on another host is still a work context, kept as given.
  assert.equal(foldRepository('git@gitlab.com:acme/widget.git'), 'git@gitlab.com:acme/widget')
  // Nothing is not a scope: a fact with no repository is the person's own.
  for (const empty of [null, undefined, '', '   ']) assert.equal(foldRepository(empty), null, String(empty))
})

test('a person-level fact applies everywhere and a repository fact only where that repository is used', () => {
  assert.equal(repositoryApplies(null, []), true)
  assert.equal(repositoryApplies(null, ['acme/widget']), true)
  assert.equal(repositoryApplies('acme/widget', ['acme/other']), false)
  assert.equal(repositoryApplies('acme/widget', ['acme/other', 'https://github.com/Acme/Widget.git']), true, 'spellings of one remote match')
  assert.equal(repositoryApplies('acme/widget', []), false, 'a chat that names no repository is told only person-level facts')
})

