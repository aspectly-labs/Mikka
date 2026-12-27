import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { localDrivePath } from './run-drive'

it('resolves only relative Drive paths inside the folder', () => {
  const root = resolve('drive')
  expect(localDrivePath(root, '../notes.md')).toBeNull()
  expect(localDrivePath(root, '/abs')).toBeNull()
  expect(localDrivePath(root, 'a/./b')).toBeNull()
  expect(localDrivePath(root, 'a/b.md')).toBe(resolve(root, 'a/b.md'))
})
