import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sniffTaskFileMediaType, taskFileDisplayPath, taskFileDownloadPath, taskInlineFileUploadPath } from '@/lib/task-attachments/contract'
import { referencedTaskFileIds } from './document'

const AT = '2026-11-25T10:00:00.000Z'
const FILE = '0f8c7b1e-5d2a-4c3b-9a1f-2e3d4c5b6a79'
const OTHER_FILE = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d'

test('inline files are referenced by taskFile nodes, task-file links and live comments only', () => {
  const content = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'taskFile', attrs: { id: FILE.toUpperCase(), name: 'a.png' } },
    { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: `/mikka${taskFileDownloadPath('t', OTHER_FILE)}&disposition=inline` } }] },
    { type: 'text', text: 'elsewhere', marks: [{ type: 'link', attrs: { href: 'https://example.com/?id=2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e' } }] },
  ] }] }
  assert.deepEqual(referencedTaskFileIds(content, []).sort(), [FILE, OTHER_FILE].sort())
  const third = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f'
  const threads = [{ id: 't', author: 'a', createdAt: AT, resolved: false, messages: [
    { id: 'm1', author: 'a', body: 'x', at: AT, attachments: [{ id: third, name: 'b', size: 1, mediaType: null }] },
    { id: 'm2', author: 'a', body: '', at: AT, deletedAt: AT, attachments: [{ id: '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a', name: 'c', size: 1, mediaType: null }] },
  ] }]
  assert.deepEqual(referencedTaskFileIds(null, threads), [third])
})

test('inline task files: image types come from the bytes, and their paths share the task route', () => {
  assert.equal(sniffTaskFileMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png')
  assert.equal(sniffTaskFileMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(sniffTaskFileMediaType(new TextEncoder().encode('GIF8')), null)
  assert.equal(sniffTaskFileMediaType(new TextEncoder().encode('GIF87a')), 'image/gif')
  assert.equal(sniffTaskFileMediaType(new TextEncoder().encode('GIF89a...')), 'image/gif')
  assert.equal(sniffTaskFileMediaType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp')
  assert.equal(sniffTaskFileMediaType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')), null)
  assert.equal(sniffTaskFileMediaType(new Uint8Array([])), null)
  assert.equal(taskFileDisplayPath('t', FILE), `/api/tasks/t/attachments?id=${FILE}&disposition=inline`)
  assert.equal(taskInlineFileUploadPath('t', FILE), `/api/tasks/t/attachments?id=${FILE}&placement=inline`)
})
