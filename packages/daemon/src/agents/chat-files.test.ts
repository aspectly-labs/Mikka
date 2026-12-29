import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatFileReference, splitChatFiles, withChatFiles } from '@mikka/protocol/chat-attachments'
import { materializeChatFiles } from './chat-files'

describe('chat attachments delivered to an Agent', () => {
  const id = '10000000-0000-4000-8000-00000000000a'
  const bytes = Buffer.from('# Real Markdown\n\n中文内容\n')
  const file = {
    id,
    name: '../../需求.md',
    mediaType: 'text/markdown',
    size: bytes.length,
    data: bytes.toString('base64'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    text: bytes.toString('utf8'),
  }
  it('materializes original and extracted bytes inside a host-selected directory and preserves retries', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mikka-chat-files-'))
    try {
      const input = { prompt: splitChatFiles(`Read these files\n${chatFileReference(file)}`), followUp: splitChatFiles('') }
      const result = await materializeChatFiles(input, directory, async () => file)
      expect(result.prompt).toContain(join(directory, `${id}.md`))
      expect(result.followUp).toBe('')
      expect(await readFile(join(directory, `${id}.md`))).toEqual(bytes)
      expect(await readFile(join(directory, `${id}.extracted.txt`), 'utf8')).toEqual(file.text)
      expect(await materializeChatFiles(input, directory, async () => file)).toEqual(result)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  it('preserves the order, trusted names and extracted text of expired files in each message', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mikka-chat-expired-'))
    try {
      const { id, name, mediaType, size, text } = file
      const expired = { id, name, mediaType, size, text, expired: true } as const
      const task = { ...expired, id: '10000000-0000-4000-8000-00000000000b', name: 'task.md', text: null }
      const note = { ...expired, id: '10000000-0000-4000-8000-00000000000c', name: 'note.md', text: null }
      const files = new Map([expired, task, note].map(f => [f.id, f]))
      const { prompt, followUp } = await materializeChatFiles({
        prompt: splitChatFiles(withChatFiles('Task', [expired, task])),
        followUp: splitChatFiles(withChatFiles('Note', [note, { id: id.toUpperCase(), name: 'untrusted.exe' }])),
      }, directory, async id => files.get(id)!)
      const textPath = join(directory, `${id}.extracted.txt`)
      const summary = { name, expired: true, textPath }
      expect(prompt).toContain(JSON.stringify([summary, { name: task.name, expired: true }]))
      expect(followUp).toContain(JSON.stringify([{ name: note.name, expired: true }, summary]))
      expect(await readFile(textPath, 'utf8')).toEqual(text)
      await expect(readFile(join(directory, `${id}.md`))).rejects.toHaveProperty('code', 'ENOENT')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('needs no directory or downloader for plain text and fails before disk access for a missing downloader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mikka-chat-files-'))
    try {
      const directory = join(root, 'inputs')
      const prompt = splitChatFiles('  plain text\n')
      expect(await materializeChatFiles({ prompt, followUp: splitChatFiles('  ') }, directory))
        .toEqual({ prompt: '  plain text\n', followUp: '  ' })
      await expect(materializeChatFiles({ prompt, followUp: splitChatFiles(chatFileReference(file)) }, directory))
        .rejects.toThrow('Run attachments unavailable')
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses changed identities, corrupted bytes and existing symlinks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mikka-chat-files-'))
    try {
      const input = { prompt: splitChatFiles(chatFileReference(file)) }
      await expect(
        materializeChatFiles(input, directory, async () => ({
          ...file,
          id: '10000000-0000-4000-8000-000000000002',
        })),
      ).rejects.toThrow('identity')
      await expect(
        materializeChatFiles(input, directory, async () => ({
          ...file,
          data: Buffer.from('changed').toString('base64'),
        })),
      ).rejects.toThrow('content')
      await symlink(join(directory, 'elsewhere'), join(directory, `${id}.md`))
      await expect(materializeChatFiles(input, directory, async () => file)).rejects.toThrow('unavailable')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
