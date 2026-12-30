import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { HttpServerLink } from '../src/server-link-http'
import { CLOUD_SERVER } from '../src/device-server'
import { materializeChatFiles } from '../src/agents/chat-files'
import { createReadStream } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_FILE_MAX_BYTES, chatFileReference, splitChatFiles } from '@mikka/protocol/chat-attachments'
import type { RunAssignment } from '../src/server-link'

it('large file downloads use the private storage capability without forwarding the device credential', async () => {
  const chunk = Buffer.alloc(1024 * 1024, 42)
  const expected = createHash('sha256')
  for (let offset = 0; offset < CHAT_FILE_MAX_BYTES; offset += chunk.length) expected.update(chunk)
  const file = {
    id: '10000000-0000-4000-8000-000000000001',
    name: 'large.zip',
    mediaType: 'application/zip',
    size: CHAT_FILE_MAX_BYTES,
    sha256: null,
    storageEtag: '"aabbcc"',
    text: null,
    downloadUrl: 'https://account.r2.cloudflarestorage.com/bucket/private?signature=fixture',
  }
  let deviceReads = 0
  let storageReads = 0
  const fetcher = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url).includes('/register')) return new Response(null, { status: 204 })
    const headers = new Headers(init?.headers)
    if (new URL(String(url)).hostname.endsWith('.r2.cloudflarestorage.com')) {
      storageReads++
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('cookie')).toBeNull()
      expect(headers.get('x-vercel-protection-bypass')).toBeNull()
      expect(init?.redirect).toBe('error')
      let offset = 0
      const stream = new ReadableStream({
        pull(controller) {
          if (offset === file.size) return controller.close()
          controller.enqueue(chunk)
          offset += chunk.length
        },
      })
      return new Response(stream, { headers: { etag: file.storageEtag } })
    }
    deviceReads++
    expect(headers.get('authorization')).toBe('Bearer private-device-session')
    expect(new URL(String(url)).searchParams.get('transfer')).toBe('stream')
    return Response.json(file)
  }) as typeof fetch
  const link = new HttpServerLink(CLOUD_SERVER, fetcher)
  await link
    .registerDevice('private-device-session', {
      name: 'fixture',
      platform: 'linux',
      arch: 'x64',
      daemonVersion: '1',
      protocolVersion: 3,
      harnesses: [],
    })
    .catch(() => {})
  const adapterStateDir = await mkdtemp(join(tmpdir(), 'mikka-http-attachment-'))
  try {
    const ref = chatFileReference(file)
    const input = [splitChatFiles(`Task\n${ref}`), splitChatFiles(`Note\n${ref}`)]
    const assignment = { runId: 'run', deviceId: 'device' } as RunAssignment
    const [prompt, followUp] = await materializeChatFiles(input, {
      adapterStateDir,
      runId: assignment.runId,
      download: id => link.downloadChatFile(assignment, id, new AbortController().signal),
    })
    const directory = join(adapterStateDir, 'inputs', assignment.runId)
    const path = join(directory, `${file.id}.zip`)
    expect(prompt).toMatch(/^Task\n\nAttached files/)
    expect(followUp).toMatch(/^Note\n\nAttached files/)
    expect(prompt).toContain(path)
    expect(followUp).toContain(path)
    expect((await stat(path)).size).toBe(file.size)
    const actual = createHash('sha256')
    for await (const bytes of createReadStream(path)) actual.update(bytes)
    expect(actual.digest('hex')).toBe(expected.digest('hex'))
    expect(deviceReads).toBe(1)
    expect(storageReads).toBe(1)
    expect(await readdir(directory)).toEqual([`${file.id}.zip`])
  } finally {
    await rm(adapterStateDir, { recursive: true, force: true })
  }
})

it('a download capability cannot select a different origin or exceed its authorized file size', async () => {
  const file = {
    id: '10000000-0000-4000-8000-000000000001',
    name: 'file.md',
    mediaType: 'text/markdown',
    size: 1,
    sha256: 'a'.repeat(64),
    text: null,
    downloadUrl: 'http://127.0.0.1/private',
  }
  const assignment = { runId: 'run', deviceId: 'device' } as RunAssignment
  let external = false,
    cancelled = false
  const fetcher = (async (url: Parameters<typeof fetch>[0]) => {
    if (String(url).startsWith(CLOUD_SERVER)) return Response.json(file)
    external = true
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2))
        },
        cancel() {
          cancelled = true
        },
      }),
    )
  }) as typeof fetch
  const link = new HttpServerLink(CLOUD_SERVER, fetcher)
  await expect(link.downloadChatFile(assignment, file.id, new AbortController().signal)).rejects.toThrow(
    'origin',
  )
  expect(external).toBe(false)
  file.downloadUrl = 'https://account.r2.cloudflarestorage.com/private'
  const adapterStateDir = await mkdtemp(join(tmpdir(), 'mikka-http-attachment-'))
  try {
    await expect(materializeChatFiles([splitChatFiles(chatFileReference(file))], {
      adapterStateDir,
      runId: assignment.runId,
      download: id => link.downloadChatFile(assignment, id, new AbortController().signal),
    })).rejects.toThrow('content mismatch')
    expect(cancelled).toBe(true)
    expect(await readdir(join(adapterStateDir, 'inputs', assignment.runId))).toEqual([])
  } finally {
    await rm(adapterStateDir, { recursive: true, force: true })
  }
})

it('relays device attachments and captures only through the selected custom server', async () => {
  const endpoint = 'https://self.example/mikka'
  const id = '10000000-0000-4000-8000-000000000001'
  const assignment = { runId: 'run', deviceId: 'device' } as RunAssignment
  const file = { id, name: 'file.txt', size: 1, mediaType: 'text/plain', text: null, sha256: 'a'.repeat(64) }
  const storage = 'https://account.r2.cloudflarestorage.com/private'
  let direct = false
  const calls: string[] = []
  const link = new HttpServerLink(endpoint, async (url, init) => {
    const path = new URL(String(url))
    calls.push(path.origin)
    expect(path.searchParams.get('transfer')).toBe('buffered')
    expect(path.pathname.startsWith('/mikka/v1/')).toBe(true)
    if (init?.method === 'PUT') return new Response(null, { status: 204 })
    if (init?.method === 'POST') return Response.json({ captureId: id, upload: { target: 'server' } })
    return Response.json(direct ? { ...file, downloadUrl: storage } : { ...file, data: 'YQ==' })
  })
  const read = () => link.downloadChatFile(assignment, id, new AbortController().signal)
  expect(await read()).toMatchObject({ data: 'YQ==' })
  direct = true
  await expect(read()).rejects.toThrow('relayed')
  const slot = await link.beginCapture('run', { title: 'Evidence', contentType: 'image/png', size: 1, sha256: file.sha256 })
  expect(await link.resumeCapture('run', id)).toEqual(slot)
  await link.sendCapture('run', id, slot.upload, Uint8Array.of(0), 'image/png')
  await expect(link.sendCapture('run', id, { target: 'storage', url: storage, headers: {} }, Uint8Array.of(0), 'image/png')).rejects.toThrow('relayed')
  expect(calls).toEqual(Array(5).fill('https://self.example'))
})
