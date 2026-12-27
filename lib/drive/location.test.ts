import assert from 'node:assert/strict'
import test from 'node:test'

const previousBase = process.env.MIKKA_BASE_PATH
process.env.MIKKA_BASE_PATH = '/mikka'
const { driveFileLocation, driveVolumeUrl } = await import('./location')
if (previousBase === undefined) delete process.env.MIKKA_BASE_PATH
else process.env.MIKKA_BASE_PATH = previousBase

test('personal and shared Project files retain distinct scopes and literal continuation paths', () => {
  const personal = driveFileLocation('workspace', 'project-user', 'project')
  const shared = driveFileLocation('workspace', 'project', 'project')
  const own = new URL(driveVolumeUrl(personal), 'https://example.invalid')
  assert.deepEqual(Object.fromEntries(own.searchParams), { workspaceId: 'workspace', projectId: 'project' })
  const query = { view: 'skills', afterVolume: 'volume', afterPath: 'a #/SKILL.md' }
  const url = new URL(driveVolumeUrl(shared, '', query), 'https://example.invalid')
  assert.equal(url.pathname, '/mikka/api/drive/volumes')
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    workspaceId: 'workspace', projectId: 'project', driveScope: 'project', ...query,
  })
})

test('Workspace Files select the team location independently of private and Project files', () => {
  const location = driveFileLocation('tenant', 'team-workspace')
  const url = new URL(driveVolumeUrl(location), 'https://example.invalid')
  assert.equal(url.searchParams.get('workspaceId'), 'tenant')
  assert.equal(url.searchParams.get('driveScope'), 'team-workspace')
  assert.equal(url.searchParams.has('projectId'), false)
})

test('file links retain the tenant and immutable version', () => {
  const link = driveVolumeUrl('workspace-a', '/volume/files', { path: 'a b/#notes.md', versionId: 'version-1' })
  const url = new URL(link, 'https://example.invalid')
  assert.equal(url.pathname, '/mikka/api/drive/volumes/volume/files')
  assert.equal(url.searchParams.get('workspaceId'), 'workspace-a')
  assert.equal(url.searchParams.get('path'), 'a b/#notes.md')
  assert.equal(url.searchParams.get('versionId'), 'version-1')
})

test('file history preserves literal path characters, cursor and workspace scope', () => {
  const path = 'notes/a & + #%.md'
  const url = new URL(driveVolumeUrl('workspace-a', '/folder/versions', { path, before: 'cursor' }), 'https://example.invalid')
  assert.equal(url.pathname, '/mikka/api/drive/volumes/folder/versions')
  assert.deepEqual(Object.fromEntries(url.searchParams), { workspaceId: 'workspace-a', path, before: 'cursor' })
})
