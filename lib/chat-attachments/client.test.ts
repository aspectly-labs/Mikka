import assert from 'node:assert/strict'
import { test } from 'node:test'
import { uploadChatFile } from './client'

test('Web clients opt into R2 while the bundled renderer keeps same-origin upload', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'location', original)
    else Reflect.deleteProperty(globalThis, 'location')
  })
  const urls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url)
    return Response.json({ error: 'tooLarge' }, { status: 413 })
  })
  const scope = { kind: 'bot', id: '30000000-0000-4000-8000-000000000001' } as const
  for (const protocol of ['https:', 'mikka:']) {
    Object.defineProperty(globalThis, 'location', { value: { protocol }, configurable: true })
    await assert.rejects(uploadChatFile(new File(['file'], 'sample.zip'), scope, new AbortController().signal, () => {}), {
      code: 'tooLarge',
    })
  }
  assert.match(urls[0], /\/api\/chat\/attachments\?transport=direct$/)
  assert.match(urls[1], /\/api\/chat\/attachments$/)
})

test('a lost completion response retries the same file without uploading or deleting it again', async (t) => {
  const id = '10000000-0000-4000-8000-000000000001'
  const metadata = { id, name: 'notes.md', size: 5, mediaType: 'text/markdown' }
  let puts = 0,
    completions = 0,
    inits = 0,
    deletes = 0
  class Upload {
    upload = { onprogress: undefined }
    status = 200
    responseText = ''
    onload?: () => void
    onerror?: () => void
    open() {}
    setRequestHeader() {}
    abort() {}
    send() {
      puts++
      queueMicrotask(() => this.onload?.())
    }
  }
  const xhrDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Upload })
  t.after(() => {
    if (xhrDescriptor) Object.defineProperty(globalThis, 'XMLHttpRequest', xhrDescriptor)
    else Reflect.deleteProperty(globalThis, 'XMLHttpRequest')
  })
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deletes++
      return Response.json({})
    }
    if (String(url).includes('?info')) return Response.json({}, { status: 404 })
    const data = JSON.parse(String(init?.body))
    if (data.operation === 'init') {
      inits++
      return Response.json({ id, uploadUrl: 'https://storage.example/upload', headers: {} })
    }
    completions++
    if (completions === 1) throw new TypeError('Connection lost after server completion')
    assert.equal(data.id, id)
    return Response.json(metadata)
  })
  const file = new File(['hello'], 'notes.md', { type: 'text/markdown' })
  const scope = { kind: 'bot' as const, id }
  await assert.rejects(
    uploadChatFile(file, scope, new AbortController().signal, () => {}),
    /Connection lost/,
  )
  assert.deepEqual(await uploadChatFile(file, scope, new AbortController().signal, () => {}), metadata)
  assert.deepEqual({ puts, completions, inits, deletes }, { puts: 1, completions: 2, inits: 1, deletes: 0 })
})

test('same-origin parts remain below the platform body limit and a lost part response retries the same bytes', async (t) => {
  const id = '20000000-0000-4000-8000-000000000001'
  const chunkSize = 3 * 1024 * 1024
  const file = new File([new Uint8Array(chunkSize + 17).fill(42)], 'image.png', { type: 'image/png' })
  const metadata = { id, name: file.name, size: file.size, mediaType: file.type }
  const parts: { url: string; body: Blob }[] = []
  let lost = true,
    inits = 0
  class Upload {
    upload = { onprogress: undefined }
    status = 200
    responseText = '{}'
    onload?: () => void
    onerror?: () => void
    url = ''
    open(method: string, url: string) {
      assert.equal(method, 'POST')
      this.url = url
    }
    setRequestHeader() {}
    abort() {}
    send(body: Blob) {
      parts.push({ url: this.url, body })
      queueMicrotask(() => {
        if (lost) {
          lost = false
          this.onerror?.()
        } else this.onload?.()
      })
    }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Upload })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'XMLHttpRequest', descriptor)
    else Reflect.deleteProperty(globalThis, 'XMLHttpRequest')
  })
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.notEqual(init?.method, 'DELETE', 'uncertain responses preserve their immutable upload')
    if (String(url).includes('?info')) return Response.json({}, { status: 404 })
    const body = JSON.parse(String(init?.body))
    if (body.operation === 'init') {
      inits++
      return Response.json({ id, chunkSize })
    }
    assert.equal(body.id, id)
    return Response.json(metadata)
  })
  const scope = { kind: 'group' as const, id }
  await assert.rejects(
    uploadChatFile(file, scope, new AbortController().signal, () => {}),
    /unavailable/,
  )
  assert.deepEqual(await uploadChatFile(file, scope, new AbortController().signal, () => {}), metadata)
  assert.equal(inits, 1)
  assert.deepEqual(
    parts.map((part) => part.body.size),
    [chunkSize, chunkSize, 17],
  )
  assert.deepEqual(
    parts.map((part) => new URL(part.url, 'https://mikka.invalid').searchParams.get('part')),
    ['0', '0', '1'],
  )
  assert.deepEqual(
    Buffer.from(await parts[0].body.arrayBuffer()),
    Buffer.from(await parts[1].body.arrayBuffer()),
  )
})

test('caller cancellation aborts the upload and keeps the existing cleanup behavior', async t => {
  let started!: () => void
  const sent = new Promise<void>(resolve => { started = resolve })
  let aborted = 0, deletes = 0
  class Upload {
    upload = { onprogress: undefined }
    open() {}
    setRequestHeader() {}
    abort() { aborted++ }
    send() { started() }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Upload })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'XMLHttpRequest', descriptor); else Reflect.deleteProperty(globalThis, 'XMLHttpRequest') })
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'DELETE') { deletes++; return Response.json({}) }
    return Response.json({ id: '30000000-0000-4000-8000-000000000001', uploadUrl: 'https://storage.example/upload' })
  })
  const caller = new AbortController()
  const upload = uploadChatFile(new File(['hello'], 'cancel.md'), { kind: 'bot', id: '30000000-0000-4000-8000-000000000001' }, caller.signal, () => {})
  await sent
  const rejected = assert.rejects(upload, { name: 'AbortError' })
  caller.abort()
  await rejected
  assert.deepEqual({ aborted, deletes }, { aborted: 1, deletes: 1 })
})

test('uploads arbitrary file types including .zip, .svg, and extensionless files with empty browser MIME', async (t) => {
  const scope = { kind: 'thread' as const, id: '60000000-0000-4000-8000-000000000001' }
  const cases = [
    {
      id: '60000000-0000-4000-8000-000000000010',
      file: new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'bundle.zip', { type: 'application/zip' }),
      serverMediaType: 'application/zip',
    },
    {
      id: '60000000-0000-4000-8000-000000000011',
      file: new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'logo.svg', { type: 'image/svg+xml' }),
      serverMediaType: 'image/svg+xml',
    },
    {
      id: '60000000-0000-4000-8000-000000000012',
      file: new File([new Uint8Array([0x00, 0x01, 0x02])], 'README', { type: '' }),
      serverMediaType: 'application/octet-stream',
    },
  ] as const
  const initialized: Array<{ name: string; size: number; mediaType: string }> = []
  class Upload {
    upload = { onprogress: undefined }
    status = 200
    responseText = '{}'
    onload?: () => void
    onerror?: () => void
    open() {}
    setRequestHeader() {}
    abort() {}
    send() {
      queueMicrotask(() => this.onload?.())
    }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Upload })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'XMLHttpRequest', descriptor)
    else Reflect.deleteProperty(globalThis, 'XMLHttpRequest')
  })
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (body.operation === 'init') {
      initialized.push({ name: body.name, size: body.size, mediaType: body.mediaType })
      const matched = cases.find((entry) => entry.file.name === body.name)!
      return Response.json({ id: matched.id, chunkSize: 3 * 1024 * 1024 })
    }
    const matched = cases.find((entry) => entry.id === body.id)!
    return Response.json({
      id: matched.id,
      name: matched.file.name,
      size: matched.file.size,
      mediaType: matched.serverMediaType,
    })
  })
  for (const entry of cases) {
    const uploaded = await uploadChatFile(entry.file, scope, new AbortController().signal, () => {})
    assert.deepEqual(uploaded, {
      id: entry.id,
      name: entry.file.name,
      size: entry.file.size,
      mediaType: entry.serverMediaType,
    })
  }
  assert.deepEqual(initialized, [
    { name: 'bundle.zip', size: 4, mediaType: 'application/zip' },
    { name: 'logo.svg', size: 41, mediaType: 'image/svg+xml' },
    { name: 'README', size: 3, mediaType: '' },
  ])
})

test('requiring refresh aborts same-origin parts and direct uploads without cleanup requests or new work', async t => {
  const uploads: { url: string; aborted: boolean }[] = []
  let fetches = 0, deletes = 0, completions = 0
  class Upload {
    upload = { onprogress: undefined }
    url = ''
    entry: { url: string; aborted: boolean } | undefined
    open(_method: string, url: string) { this.url = url }
    setRequestHeader() {}
    abort() { if (this.entry) this.entry.aborted = true }
    send() { this.entry = { url: this.url, aborted: false }; uploads.push(this.entry) }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Upload })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'XMLHttpRequest', descriptor); else Reflect.deleteProperty(globalThis, 'XMLHttpRequest') })
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    fetches++
    if (init?.method === 'DELETE') { deletes++; return Response.json({}) }
    const data = JSON.parse(String(init?.body))
    if (data.operation === 'complete') { completions++; return Response.json({}) }
    return Response.json(data.name === 'parts.md'
      ? { id: '40000000-0000-4000-8000-000000000001', chunkSize: 2 }
      : { id: '50000000-0000-4000-8000-000000000001', uploadUrl: 'https://storage.example/upload' })
  })
  const scope = { kind: 'bot' as const, id: '40000000-0000-4000-8000-000000000001' }
  const partFile = new File(['hello'], 'parts.md')
  const directFile = new File(['hello'], 'direct.md')
  const parts = uploadChatFile(partFile, scope, new AbortController().signal, () => {})
  const direct = uploadChatFile(directFile, scope, new AbortController().signal, () => {})
  for (let n = 0; n < 100 && uploads.length < 2; n++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(uploads.length, 2)
  const partsRejected = assert.rejects(parts, { name: 'AbortError' })
  const directRejected = assert.rejects(direct, { name: 'AbortError' })
  const { markPageNeedsRefresh } = await import('../app-build')
  markPageNeedsRefresh()
  // A missing pause must fail the test rather than hang both pending uploads.
  let deadline!: ReturnType<typeof setTimeout>
  const expired = new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('uploads did not abort for refresh')), 150) })
  t.after(() => clearTimeout(deadline))
  await Promise.race([Promise.all([partsRejected, directRejected]), expired])
  assert.ok(uploads.every(upload => upload.aborted))
  assert.equal(uploads.filter(upload => upload.url.startsWith('https://storage.example')).length, 1)
  assert.equal(uploads.filter(upload => upload.url.includes('part=0')).length, 1)
  assert.deepEqual({ deletes, completions }, { deletes: 0, completions: 0 })
  const previousFetches = fetches
  await assert.rejects(uploadChatFile(partFile, scope, new AbortController().signal, () => {}), { name: 'AbortError' })
  assert.equal(fetches, previousFetches)
  assert.equal(uploads.length, 2)
})
