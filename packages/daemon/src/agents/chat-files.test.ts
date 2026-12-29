import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readdir, readFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { chatFileReference, splitChatFiles, withChatFiles } from '@mikka/protocol/chat-attachments'
import { cleanupTempDirs, tempDir } from '../../test/helpers'
import { materializeChatFiles } from './chat-files'

afterEach(cleanupTempDirs)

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
  function fixture() {
    const adapterStateDir = tempDir()
    const source = { adapterStateDir, runId: 'run', download: async () => file }
    return { source, directory: join(adapterStateDir, 'inputs', 'run') }
  }

  it('materializes original and extracted bytes inside a host-selected directory and preserves retries', async () => {
    const { source, directory } = fixture()
    const input = { prompt: splitChatFiles(`Read these files\n${chatFileReference(file)}`), followUp: splitChatFiles('') }
    const result = await materializeChatFiles(input, source)
    expect(result.prompt).toContain(join(directory, `${id}.md`))
    expect(result.followUp).toBe('')
    expect(await readFile(join(directory, `${id}.md`))).toEqual(bytes)
    expect(await readFile(join(directory, `${id}.extracted.txt`), 'utf8')).toEqual(file.text)
    expect(await materializeChatFiles(input, source)).toEqual(result)
  })
  it('preserves the order, trusted names and extracted text of expired files in each message', async () => {
    const { source, directory } = fixture()
    const { id, name, mediaType, size, text } = file
    const expired = { id, name, mediaType, size, text, expired: true } as const
    const task = { ...expired, id: '10000000-0000-4000-8000-00000000000b', name: 'task.md', text: null }
    const note = { ...expired, id: '10000000-0000-4000-8000-00000000000c', name: 'note.md', text: null }
    const files = new Map([expired, task, note].map(f => [f.id, f]))
    const { prompt, followUp } = await materializeChatFiles({
      prompt: splitChatFiles(withChatFiles('Task', [expired, task])),
      followUp: splitChatFiles(withChatFiles('Note', [note, { id: id.toUpperCase(), name: 'untrusted.exe' }])),
    }, { ...source, download: async id => files.get(id)! })
    const textPath = join(directory, `${id}.extracted.txt`)
    const summary = { name, expired: true, textPath }
    expect(prompt).toContain(JSON.stringify([summary, { name: task.name, expired: true }]))
    expect(followUp).toContain(JSON.stringify([{ name: note.name, expired: true }, summary]))
    expect(await readFile(textPath, 'utf8')).toEqual(text)
    await expect(readFile(join(directory, `${id}.md`))).rejects.toHaveProperty('code', 'ENOENT')
  })

  it('needs no directory or downloader for plain text and fails before disk access for a missing downloader', async () => {
    const { source } = fixture()
    const prompt = splitChatFiles('  plain text\n')
    expect(await materializeChatFiles({ prompt, followUp: splitChatFiles('  ') }, source))
      .toEqual({ prompt: '  plain text\n', followUp: '  ' })
    expect(await materializeChatFiles({ prompt })).toEqual({ prompt: '  plain text\n' })
    await expect(materializeChatFiles({ prompt, followUp: splitChatFiles(chatFileReference(file)) }))
      .rejects.toThrow('Run attachments unavailable')
    expect(await readdir(source.adapterStateDir)).toEqual([])
  })

  it('refuses changed identities, corrupted bytes and existing symlinks', async () => {
    const { source, directory } = fixture()
    const input = { prompt: splitChatFiles(chatFileReference(file)) }
    await expect(
      materializeChatFiles(input, { ...source, download: async () => ({
        ...file,
        id: '10000000-0000-4000-8000-000000000002',
      }) }),
    ).rejects.toThrow('identity')
    await expect(
      materializeChatFiles(input, { ...source, download: async () => ({
        ...file,
        data: Buffer.from('changed').toString('base64'),
      }) }),
    ).rejects.toThrow('content')
    await symlink(join(directory, 'elsewhere'), join(directory, `${id}.md`))
    await expect(materializeChatFiles(input, source)).rejects.toThrow('unavailable')
  })
})
