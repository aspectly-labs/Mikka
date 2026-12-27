import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isBareRepositoryName, relatedRepositories } from './repository-match'

test('a bare name has no owner and is not a URL', () => {
  for (const name of ['Mikka_test', 'mikka-test', 'MIKKA.TEST', 'Mikka test', ' Mikka_test ', 'repo.git']) assert.equal(isBareRepositoryName(name), true, name)
  for (const name of ['alexj11324/Mikka_test', 'https://github.com/alexj11324/Mikka_test', 'git@github.com:alexj11324/Mikka_test.git', 'ssh://git@github.com/a/b', '', '   ', '...', '-_', 'x'.repeat(101), 'Mikka测试']) assert.equal(isBareRepositoryName(name), false, name)
})

test('every repository whose name contains the name is a candidate, exact first; else those containing its first word', () => {
  const all = [{ fullName: 'alexj11324/mikka-web' }, { fullName: 'alexj11324/Mikka' }, { fullName: 'acme/mikka-enterprise' }, { fullName: 'alexj11324/Mikka_test' }, { fullName: 'other/web' }]
  assert.deepEqual(relatedRepositories('mikka', all).map(item => item.fullName), ['alexj11324/Mikka', 'alexj11324/mikka-web', 'acme/mikka-enterprise', 'alexj11324/Mikka_test'], 'an exact hit never hides the others')
  assert.deepEqual(relatedRepositories('Mikka site', all).map(item => item.fullName), ['alexj11324/mikka-web', 'alexj11324/Mikka', 'acme/mikka-enterprise', 'alexj11324/Mikka_test'], 'no synonyms: the first word lists the family')
  assert.deepEqual(relatedRepositories('mikka-test', all).map(item => item.fullName), ['alexj11324/Mikka_test'])
  assert.deepEqual(relatedRepositories('nothing', all), [])
})
